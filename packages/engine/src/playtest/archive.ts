import { encodeAsset, inflateAsset, type PlaytestEngineCache } from './archive-assets.js';
export type { PlaytestEngineCache } from './archive-assets.js';
import { summarizeStoreResults, storeTaskIds, type StorePlanOptions } from './store-plan.js';
export { rebasePlaytestPosition, type PlaytestPathSnapshot } from './frame-selection.js';
export { correlateStoreResults, type StorePlanOptions } from './store-plan.js';
import { createArtifactSetIdentity, type ArtifactSetManifest } from '../artifact-set.js';
import { MAX_PROJECT_DOCUMENT_BYTES } from '../browser/protocol.js';
import { canonicalIdentityJson } from '../identities.js';
import { pckMd5 } from '../pck-index.js';
import { decodePlaytestStore, encodePlaytestStore, MAX_PLAYTEST_STORE_DELTA_CHAIN, validateParsedPlaytestData } from './archive-store-codec.js';
import { diffStoreValues, isPlaytestFrameId, type PlaytestFramePosition, type PlaytestFrameSelector } from './frame-selection.js';
import { applyStoreOperations, selectStoreValue, type StoreOperation } from './store.js';
import { fixedHistoryCutoffStep, MAX_CHECKPOINT_HISTORY_BYTES, MAX_STORE_HISTORY_FRAMES } from './store-history.js';
import {
  retainedCommits, checkpointHistorySatisfies, assertPlaytestPointerFrame, playtestPointerRoot, supportsStrictPlaytestRetention,
  declaresCheckpointRetention, supportsPlaytestRetention, playtestFrameBudget, MAX_PLAYTEST_STEPS, followsPlaytestFrame, playtestBytes, playtestJSON, playtestSimulationStep, playtestSimulationTimeMs, readPlaytestStoreCommits, validPlaytestCheckpoint, validPlaytestCheckpointFields, validPlaytestContract, validPlaytestFrame, validPlaytestState,
  type PlaytestContract, type PlaytestFrame, type PlaytestObject, type PlaytestState, type PlaytestValue,
} from './game.js';

export { supportsPlaytestRetention };
export { isPlaytestFrameId, type PlaytestFrameSelector } from './frame-selection.js';

export const PLAYTEST_EXTENSION = '.godotrecord';
export const PLAYTEST_APPLICATION_ID = 0x47415231;
const legacyFullVersion = 1;
export const PLAYTEST_STORE_DELTA_VERSION = 2;
export const PLAYTEST_CLIP_VERSION = 3;
export const PLAYTEST_ROLLING_VERSION = 4;
export const PLAYTEST_BRANCH_RETENTION_VERSION = 5;
export const PLAYTEST_OPTIONAL_RETENTION_VERSION = 6;
/** Current layout for full archives, clips and rolling windows. The earlier versions are legacy. */
export const PLAYTEST_SCHEMA_VERSION = 7;
/** Same frame layout as v7. Earlier readers cannot validate more than 64 commits per step. */
export const PLAYTEST_DETAILED_HISTORY_VERSION = 8;
// Explicit opt-in only. Existing recorders keep their v7/v8 selection.
export const PLAYTEST_EXPERIMENTAL_VERSION = 9;
export type PlaytestArchiveVersion = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
const createReplayFormat = `CREATE TABLE replay_format (
  id INTEGER PRIMARY KEY CHECK(id=1), digest_version INTEGER NOT NULL, source_version INTEGER, source_digest TEXT);
  INSERT INTO replay_format VALUES (1,1,NULL,NULL);
  CREATE TABLE replay_legacy_ids (frame_id TEXT PRIMARY KEY, path TEXT NOT NULL, step INTEGER NOT NULL, UNIQUE(path,step))`;
type HistoryLimit = 'gap' | 'retention' | 'entry_limit' | 'byte_limit';
export interface PlaytestHistoryReceipt {
  history?: string;
  coverage: {
    status: 'complete' | 'partial' | 'unavailable';
    mode: 'inline' | 'detailed' | 'dense';
    reasons: HistoryLimit[];
    fromStep: number;
    toStep: number;
    entries: number;
    gaps: number[];
    bytes: number;
  };
}
export const MAX_PLAYTEST_FILE_BYTES = 320 * 1024 * 1024;
export const PLAYTEST_ASSET_BYTES = 110 * 1024 * 1024;
export const MAX_PLAYTEST_EXCERPT_POSITIONS = 600;

type ArchiveHistoryFrame = { state: PlaytestObject; reason: string; tickedTimeMs: number; timestamp: number;
  operations?: readonly StoreOperation[] };
export const MAX_PLAYTEST_EXCERPT_BYTES = 8 * 1024 * 1024;
export const MAX_PLAYTEST_STORE_TASKS = 32;
export const MAX_PLAYTEST_APPEND_FRAMES = 64;

export interface PlaytestStoreCommitCursor {
  revision: string;
  recordingRunId: string;
  timeline: string;
  direction: 'forward' | 'backward';
  from: number;
  to: number;
  step: number;
  frameId: string;
  /** Last emitted zero-based commit, or -1 for an entire empty or missing frame. */
  index: number;
  checksum: string;
}

type CommitBoundary = Omit<PlaytestStoreCommitCursor, 'checksum'>;
// Detect accidental edits even when the new boundary is itself a valid frame or commit.
function commitCursorChecksum({ revision, recordingRunId, timeline, direction, from, to, step, frameId, index }: CommitBoundary) {
  return pckMd5(new TextEncoder().encode(JSON.stringify([revision, recordingRunId, timeline, direction, from, to, step, frameId, index])));
}

export interface PlaytestStoreCommitPageOptions {
  from?: number;
  to?: number;
  direction?: PlaytestStoreCommitCursor['direction'];
  limit?: number;
  expectedRevision?: string;
  cursor?: PlaytestStoreCommitCursor;
}

type StoreSelector = { timeline?: string } & ({ step: number; frameId?: string } | { frameId: string; step?: undefined });
export type PlaytestStoreTask<Position extends StoreSelector = StoreSelector> = { taskId?: string } & (
  | { op: 'query'; at: Position; field?: string }
  | { op: 'history'; at: Position }
  | { op: 'evidence'; at: Position }
  | { op: 'events'; at: Position }
  | { op: 'diff'; from: Position; to: Position; field?: string });

export interface PlaytestFeedback {
  ownerPath: string;
  id: number;
  feedbackId?: string;
  step: number;
  frameId?: string;
  text: string;
}

export interface PlaytestFeedbackLinkTarget {
  recordingRunId: string;
  timeline: string;
  frameId: string;
  feedbackId: string;
}

export interface PlaytestClipFeedbackTarget extends Pick<PlaytestFeedbackLinkTarget, 'frameId' | 'feedbackId'> {
  step: number;
}

export interface PlaytestFeedbackDelivery {
  /** Omission preserves the legacy, complete observation window. New sharing controls use single. */
  feedbackScope?: 'single' | 'window';
  /** Receipt from previewFeedbackDelivery, checked again before publishing. */
  expectedFeedbackDigest?: string;
}

export interface PlaytestFeedbackClipSelection extends PlaytestClipFeedbackTarget, PlaytestFeedbackDelivery {
  timeline: string;
  first: number;
  last: number;
  replayPrefix: boolean;
}

export interface PlaytestFeedbackShareSelection extends Pick<PlaytestFeedbackLinkTarget, 'timeline' | 'feedbackId'>, PlaytestFeedbackDelivery {
  before: number;
  after: number;
  endAtFeedback?: true;
  step?: number;
  frameId?: string;
  replayPrefix?: boolean;
}

export interface PlaytestFeedbackShare {
  schema: 'godotai.playtest.feedback-share/1';
  file: File;
  recordingRunId: string;
  updatedAt?: string;
  timeline: string;
  feedback: PlaytestClipFeedbackTarget & Pick<PlaytestFeedback, 'text'>;
  range: { first: number; last: number };
  replayPrefix: boolean;
}

export type PlaytestClipAddress = { step: number; frameId?: string } | { step?: undefined; frameId: string };

export interface PlaytestCaptureShareSelection {
  timeline: string;
  from: PlaytestClipAddress;
  to: PlaytestClipAddress;
  replayPrefix?: boolean;
}

export interface PlaytestLiveCaptureShareSelection {
  recentSteps?: number;
  recentSeconds?: number;
  replayPrefix?: boolean;
}

export interface PlaytestCaptureShare extends Omit<PlaytestFeedbackShare, 'schema' | 'feedback'> {
  schema: 'godotai.playtest.capture-share/1';
  range: { first: number; last: number; firstFrameId?: string; lastFrameId?: string };
}

export type PlaytestExcerptSelection = {
  path: string;
  feedback: Pick<PlaytestFeedback, 'ownerPath' | 'id' | 'frameId' | 'feedbackId'>;
} & ({ before: number; after: number } | { useClipRange: true });

export interface PlaytestRangeExcerpt {
  version: 1;
  build: Pick<PlaytestHeader, 'buildKey' | 'artifactId' | 'releaseId'>;
  originalRunId: string;
  updatedAt?: string;
  timeline: { path: string; committedThrough: number; state: string };
  range: { first: number; last: number; anchor: number; tickRate: number };
  feedback?: PlaytestFeedback;
  baseline?: PlaytestState;
  frames: (Omit<PlaytestFrame, 'effects' | 'nativeSource' | 'checkpoint'> & { ownerPath: string })[];
}

export interface PlaytestExcerpt extends PlaytestRangeExcerpt {
  feedback: PlaytestFeedback;
}

export function playtestExcerptJSON(value: unknown): string {
  // The only HTML syntax significant inside an inert script element starts with "<".
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}

export type PlaytestSQLValue = string | number | null | Uint8Array;
/** Runs on the archive's existing write transaction. A failure rolls the entire write back. */
export interface PlaytestWriteFence {
  before(): void;
  after(result: { path?: string; through: number; state?: string }): void;
}

export interface PlaytestDatabase {
  engineCache?: PlaytestEngineCache;
  exec(sql: string, ...bindings: PlaytestSQLValue[]): void;
  one(sql: string, ...bindings: PlaytestSQLValue[]): Record<string, unknown> | undefined;
  all(sql: string, ...bindings: PlaytestSQLValue[]): Record<string, unknown>[];
}

export interface PlaytestRunIdentity {
  runId: string;
  workerId: string;
  runConfigurationHash: string;
}
export interface PlaytestBranchOrigin {
  run: PlaytestRunIdentity;
  captureId: number;
  restoredFrom?: number;
}

export interface PlaytestClipSource {
  timeline: string;
  first: number;
  last: number;
  replayPrefix?: true;
  feedbackTarget?: PlaytestClipFeedbackTarget;
  owners: { path: string; first: number; last: number }[];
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
  storeHistoryDurationMs?: number;
  clip?: PlaytestClipSource;
  /** Editable copy of a verified clip. The hidden prefix remains executable. */
  derivedFrom?: PlaytestClipSource & { recordingRunId: string; timelineDigest: string };
  retentionSteps?: number;
  frameStateEncoding?: 'store-and-storage-v1';
}
export interface PlaytestPath {
  /** Display-only name. References and URL parameters always use id. */
  label?: string;
  /** Historical provenance remains immutable if the active path is reparented. */
  createdFrom?: { timeline: string; step: number; frameId: string; operation: 'archive' | 'parked' };
  id: string;
  parent: string | null;
  cut: number;
  state: string;
  through: number;
  retainedFrom?: number;
  /** Derived from the confirmed tail. Hidden frames are retained only for recovery. */
  visibleStart?: number;
}

type PlaytestContinuationHead = PlaytestPath & { source: { revision: string; frameId: string } };

export interface PlaytestForkExpectation {
  source: PlaytestFramePosition;
  generation: string;
  dataVersion: number;
}

export interface PlaytestContinuationExpectation extends PlaytestForkExpectation {
  head: PlaytestPath;
  source: PlaytestFramePosition & { frameId: string };
  headFrameId: string;
  suffixFeedbackDigest: string;
  suffixFeedbackCount: number;
  intent: 'fork' | 'append' | 'replace';
}

export type PlaytestFirstContinuationRequest = {
  mode: 'fork'; id: string; parent: string; cut: number; frame: PlaytestFrame;
  origin?: PlaytestBranchOrigin; frameId?: string; window?: number; expected?: PlaytestForkExpectation;
} | {
  mode: 'replace'; expected: PlaytestContinuationExpectation; fallback: string; frame: PlaytestFrame;
  origin: PlaytestBranchOrigin; window?: number;
};

type PreparedFirstContinuation = {
  id: string;
  source: PlaytestFramePosition;
  first: number;
  json: string;
  window: number;
  requestFingerprint: string;
  origin?: PlaytestBranchOrigin;
  expected?: PlaytestPath;
};

type StepRange = { from: number; to: number };

function* unreferencedSteps({ from, to }: StepRange, references: readonly StepRange[]) {
  let next = from;
  for (const range of references) {
    if (range.to < next) continue;
    if (range.from > to) break;
    if (range.from > next) yield { from: next, to: range.from - 1 };
    next = Math.max(next, range.to + 1);
  }
  if (next <= to) yield { from: next, to };
}
export interface PlaytestObservation {
  id: number;
  ownerPath: string;
  step: number;
  kind: string;
  data: unknown;
}
export interface PlaytestFrameTarget extends PlaytestFramePosition {
  /** Positional provenance only. frameId identifies the migrated copy. */
  legacySource?: { digest: string; path: string; step: number };
  ownerPath: string;
  frame: PlaytestFrame | (PlaytestState & { step: 0 });
}
export interface PlaytestFrameEvidence extends PlaytestFrameTarget {
  sourceOwnerPath?: string;
  observations: PlaytestObservation[];
  nextObservationId: number | null;
}
export interface PlaytestFrameListItem {
  step: number;
  frameId?: string;
  ownerPath: string;
  sourceOwnerPath?: string;
}
export interface PlaytestAsset {
  path: string;
  sha256: string;
  bytes: Uint8Array;
}

type EngineMode = 'shared' | 'portable';
// Game packs and other non-engine assets never have a switchable storage mode.
type AssetVisitor = (asset: PlaytestAsset, engineMode?: EngineMode) => Promise<void>;

export interface PlaytestAssetBlob extends Pick<PlaytestAsset, 'path' | 'sha256'> {
  blob: Blob;
}

const digestPattern = /^[0-9a-f]{64}$/;
export function playtestBranchLabel(raw: string): string {
  const label = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : '';
  if (!label || label.length > 32 || /^b_[0-9a-z]+_[0-9a-f]{8}$/i.test(label) || label.includes('\0'))
    throw Error('Expected a branch display name of 1–32 characters, not a generated branch ID');
  return label;
}

const pathPattern = /^[A-Za-z0-9_-]{1,80}$/;
const feedbackIdPattern = /^[A-Za-z0-9._:-]{1,128}$/;
export function isPlaytestFeedbackId(value: unknown): value is string {
  return typeof value === 'string' && feedbackIdPattern.test(value);
}
const metadataBytes = 16 * 1024 * 1024;
const maxObservationBytes = 64 * 1024;
// Keep newly written paths cheap to seek while still reading older, longer chains.
const storeAnchorInterval = 8;
type StoreTail = { state: PlaytestObject; anchor: number };
const createFrameIds = `CREATE TABLE IF NOT EXISTS frame_ids (
  path TEXT NOT NULL, step INTEGER NOT NULL, frame_id TEXT NOT NULL UNIQUE,
  PRIMARY KEY(path,step), FOREIGN KEY(path,step) REFERENCES frames(path,step) ON DELETE CASCADE)`;

function readStorePosition(value: unknown, defaultTimeline?: () => string): PlaytestFrameSelector {
  const { timeline = defaultTimeline?.(), step, frameId } = (value ?? {}) as Partial<PlaytestFramePosition>;
  if (typeof timeline !== 'string' || !pathPattern.test(timeline)
    || frameId !== undefined && !isPlaytestFrameId(frameId))
    throw Error('Expected a valid timeline and frame ID');
  if (step === undefined && frameId !== undefined) return { timeline, frameId };
  if (typeof step !== 'number' || !Number.isSafeInteger(step) || step < 0)
    throw Error('Expected a valid timeline and step');
  return { timeline, step, ...(frameId === undefined ? {} : { frameId }) };
}

function parseStoreTask(input: unknown, defaultTimeline?: () => string): PlaytestStoreTask<PlaytestFrameSelector> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Expected a Store or archived evidence task');
  const { op, at, from, to, field = '' } = input as Record<string, unknown>;
  if (op === 'history' || op === 'evidence' || op === 'events') return { op, at: readStorePosition(at, defaultTimeline) };
  if (typeof field !== 'string' || field.length > 512) throw Error('Expected a Store field up to 512 characters');
  selectStoreValue(null, field);
  if (op === 'query') return { op, at: readStorePosition(at, defaultTimeline), field };
  if (op === 'diff') return { op, from: readStorePosition(from, defaultTimeline), to: readStorePosition(to, defaultTimeline), field };
  throw Error('Expected a Store or archived evidence task');
}

function queryStore(read: (at: PlaytestFramePosition) => PlaytestValue, at: PlaytestFramePosition, field: string) {
  const value = selectStoreValue(read(at), field);
  return { ok: true as const, ...at, field, found: value !== undefined,
    ...(value !== undefined ? { value } : {}) };
}

function diffStore(read: (at: PlaytestFramePosition) => PlaytestValue, from: PlaytestFramePosition, to: PlaytestFramePosition, field: string) {
  const before = selectStoreValue(read(from), field);
  const after = selectStoreValue(read(to), field);
  return { ok: true as const, from, to, field, changes: diffStoreValues(before, after, field) };
}

export function playtestObservationJSON(data: unknown): string {
  const json = playtestJSON(data);
  if (playtestBytes(json) > maxObservationBytes) throw Error('Playtest observation exceeds budget');
  return json;
}

function validRunIdentity(value: PlaytestRunIdentity | undefined) {
  return value && typeof value.runId === 'string' && pathPattern.test(value.runId)
    && typeof value.workerId === 'string' && pathPattern.test(value.workerId)
    && typeof value.runConfigurationHash === 'string' && digestPattern.test(value.runConfigurationHash);
}

function validBranchOrigin(origin: PlaytestBranchOrigin, through: number, contract: PlaytestContract) {
  return validRunIdentity(origin?.run) && Number.isSafeInteger(origin.captureId) && origin.captureId > 0
    && (origin.restoredFrom === undefined || contract.checkpointTakeover === true
      && Number.isSafeInteger(origin.restoredFrom) && origin.restoredFrom > 0 && origin.restoredFrom <= through);
}

function branchOriginData(origin: PlaytestBranchOrigin) {
  const { runId, workerId, runConfigurationHash } = origin.run;
  return { run: { runId, workerId, runConfigurationHash }, captureId: origin.captureId,
    ...(origin.restoredFrom === undefined ? {} : { restoredFrom: origin.restoredFrom }) };
}

export class PlaytestArchiveError extends Error {
  constructor(readonly code: 'invalid_archive' | 'invalid_identity' | 'missing_asset' | 'corrupt_asset' | 'checkpoint_unavailable' | 'prefix_unavailable'
    | 'clip_read_only' | 'frame_unavailable' | 'feedback_unavailable' | 'feedback_conflict' | 'feedback_link_unavailable'
    | 'busy' | 'not_ready' | 'unsupported', message: string) {
    super(message);
  }
}

export class PlaytestHeadChangedError extends Error {
  readonly code = 'E_PLAYTEST_HEAD_CHANGED';
}

export class PlaytestWriteConflictError extends Error {
  readonly code = 'E_PLAYTEST_WRITE_CONFLICT';
}

export class PlaytestContinuationError extends Error {
  constructor(readonly code: 'E_PLAYTEST_HEAD_BUSY' | 'E_PLAYTEST_STEP_RANGE' | 'E_PLAYTEST_SUFFIX_OCCUPIED', message: string) {
    super(message);
  }
}

class InvalidPlaytestFrame extends PlaytestArchiveError {
  constructor(path: string, step: number) {
    super('invalid_archive', `Invalid playtest frame at ${path}:${step}`);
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

const assetColumns = 'path,sha256,raw_size,encoding,length(bytes) AS stored,typeof(bytes) AS kind';

function assetReceipt(row: Record<string, unknown>) {
  const { path, sha256, raw_size: byteLength, encoding, stored: storedBytes } = row;
  if (!playtestAssetName(path) || typeof sha256 !== 'string' || !digestPattern.test(sha256)
    || typeof byteLength !== 'number' || !Number.isSafeInteger(byteLength) || byteLength < 1 || byteLength > PLAYTEST_ASSET_BYTES
    || row.kind !== 'blob' || typeof storedBytes !== 'number'
    || !(encoding === 'raw' && storedBytes === byteLength || encoding === 'shared' && storedBytes === 0
      || encoding === 'zlib' && storedBytes > 0 && storedBytes < byteLength))
    throw new PlaytestArchiveError('corrupt_asset', 'Invalid playtest asset receipt ' + path);
  if (encoding === 'shared' && path.startsWith('packs/'))
    throw new PlaytestArchiveError('invalid_archive', 'Game packs must be embedded');
  return { path, sha256, byteLength, encoding, storedBytes };
}

function requireAsset(entries: ReadonlyMap<string, ReturnType<typeof assetReceipt>>, path: string, digest: string, bytes?: number) {
  const entry = entries.get(path);
  if (!entry) throw new PlaytestArchiveError('missing_asset', 'Missing required playtest asset ' + path);
  if (entry.sha256 !== digest || bytes !== undefined && entry.byteLength !== bytes)
    throw new PlaytestArchiveError('corrupt_asset', 'Playtest asset receipt differs for ' + path);
}

export async function playtestDigest(bytes: Uint8Array): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)),
    value => value.toString(16).padStart(2, '0')).join('');
}

function verifyClipSource(clip: PlaytestClipSource) {
  if (!clip || typeof clip.timeline !== 'string' || !pathPattern.test(clip.timeline)
    || !Number.isSafeInteger(clip.first) || !Number.isSafeInteger(clip.last) || clip.first < 0
    || clip.last < Math.max(clip.first, 1) || clip.last - Math.max(1, clipReplayStart(clip)) >= MAX_PLAYTEST_STEPS
    || (clip.replayPrefix !== undefined && (clip.replayPrefix !== true || clip.first === 0))
    || !Array.isArray(clip.owners) || !clip.owners.length || clip.owners.length > 128)
    throw Error('Invalid playtest clip range');
  let next = clip.first;
  for (const owner of clip.owners) {
    if (!owner || typeof owner.path !== 'string' || !pathPattern.test(owner.path) || owner.first !== next
      || !Number.isSafeInteger(owner.last) || owner.last < owner.first || owner.last > clip.last)
      throw Error('Invalid playtest clip frame ownership');
    next = owner.last + 1;
  }
  if (next !== clip.last + 1) throw Error('Playtest clip ownership has a gap');
  const target = clip.feedbackTarget;
  if (target !== undefined && (!target || !Number.isSafeInteger(target.step) || target.step < Math.max(1, clip.first)
    || target.step > clip.last || !isPlaytestFrameId(target.frameId) || target.frameId.startsWith('initial:')
    || !isPlaytestFeedbackId(target.feedbackId)))
    throw Error('Invalid playtest clip feedback target');
}

function clipReplayStart(clip?: PlaytestClipSource) {
  return clip?.replayPrefix ? 0 : clip?.first ?? 0;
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
    || !validRunIdentity(value.recordingRun)
    || retainedCommits(value.contract.historyRequirement) > 0 && value.storeHistoryDurationMs === undefined
    || value.storeHistoryDurationMs !== undefined && (!Number.isFinite(value.storeHistoryDurationMs) || value.storeHistoryDurationMs < 0)
    || value.frameStateEncoding !== undefined && (value.frameStateEncoding !== 'store-and-storage-v1' || value.contract.storage !== true)
    || !validPlaytestState(value.initial, value.contract) || playtestBytes(playtestJSON(value.initial)) > playtestFrameBudget(value.contract))
    throw Error('Invalid playtest header');
  if (value.clip !== undefined) {
    verifyClipSource(value.clip);
    if (clipReplayStart(value.clip) > 0 && value.contract.checkpointVersion !== 1) throw Error('Playtest clip requires a checkpoint contract');
  }
  if (value.derivedFrom !== undefined) {
    const source = value.derivedFrom;
    verifyClipSource(source);
    if (value.clip || clipReplayStart(source) > 1 && !declaresCheckpointRetention(value.contract) || typeof source.recordingRunId !== 'string'
      || !pathPattern.test(source.recordingRunId) || source.recordingRunId === value.recordingRun.runId
      || typeof source.timelineDigest !== 'string' || !digestPattern.test(source.timelineDigest))
      throw Error('Invalid derived playtest archive');
  }
  if (value.retentionSteps !== undefined && (value.clip !== undefined || !declaresCheckpointRetention(value.contract)
    || value.contract.version === 2 && value.contract.historyRequirement !== undefined
      && value.contract.historyRequirement !== 'diagnostic' && !isStrictRolling(value)
    || !Number.isSafeInteger(value.retentionSteps) || value.retentionSteps < MAX_PLAYTEST_APPEND_FRAMES || value.retentionSteps > MAX_PLAYTEST_STEPS))
    throw Error('Rolling retention requires a valid window and independently replayable checkpoints');
}

export function isStrictRolling(header: PlaytestHeader) {
  return !!header.retentionSteps && (header.storeHistoryDurationMs ?? 0) > 0 && supportsStrictPlaytestRetention(header.contract);
}

// Old rolling archives remain readable even when their contract precludes new cuts.
function requireRollingRetention(contract: PlaytestContract) {
  if (!supportsPlaytestRetention(contract))
    throw Error('Rolling retention requires independently replayable checkpoints. Keep the full recording for projects that require Store history.');
}

function supportedArchiveVersion(version: unknown): version is PlaytestArchiveVersion {
  return typeof version === 'number' && Number.isInteger(version) && version >= legacyFullVersion && version <= PLAYTEST_EXPERIMENTAL_VERSION;
}

function verifyArchiveVersion(header: PlaytestHeader, version: PlaytestArchiveVersion) {
  if (version === PLAYTEST_EXPERIMENTAL_VERSION) return;
  if (header.contract.archiveProtocol !== undefined) throw Error('Large frames require experimental v9');
  if ((header.contract.storeHistoryMode === 'detailed') !== (version === PLAYTEST_DETAILED_HISTORY_VERSION))
    throw Error('Playtest Store history mode differs from its archive version');
  if (version >= PLAYTEST_SCHEMA_VERSION) return;
  if ((version === PLAYTEST_CLIP_VERSION) !== (header.clip !== undefined)
    || (version === PLAYTEST_OPTIONAL_RETENTION_VERSION ? !declaresCheckpointRetention(header.contract)
      : (version === PLAYTEST_ROLLING_VERSION || version === PLAYTEST_BRANCH_RETENTION_VERSION) !== (header.retentionSteps !== undefined)))
    throw Error('Playtest archive version differs from its header');
}

const createPathRetention = `CREATE TABLE path_retention (
  path TEXT PRIMARY KEY REFERENCES paths(id), first INTEGER NOT NULL CHECK(first>1)
)`;

function readArchiveUpdatedAt(db: PlaytestDatabase) {
  const table = db.one("SELECT type FROM sqlite_schema WHERE name='archive_metadata'");
  if (!table) return undefined;
  const invalid = () => new PlaytestArchiveError('invalid_archive', 'Invalid playtest archive modification time');
  if (table.type !== 'table' || db.all('PRAGMA table_info(archive_metadata)').map(column => column.name).join(' ') !== 'id updated_at')
    throw invalid();
  const rows = db.all('SELECT id, substr(updated_at,1,25) AS updatedAt FROM archive_metadata LIMIT 2');
  const value = rows[0]?.updatedAt;
  if (rows.length !== 1 || rows[0].id !== 1 || typeof value !== 'string' || value.length !== 24) throw invalid();
  const timestamp = new Date(value);
  if (!Number.isFinite(timestamp.valueOf()) || timestamp.toISOString() !== value) throw invalid();
  return value;
}

/** Call inside the same SQLite transaction as the recording mutation. */
function writeArchiveUpdatedAt(db: PlaytestDatabase) {
  // The presentation timestamp is not a revision. Two commits can share a millisecond.
  if (!db.one("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='archive_revision'"))
    db.exec('CREATE TABLE archive_revision (id INTEGER PRIMARY KEY CHECK(id=1), token TEXT NOT NULL)');
  db.exec('INSERT OR REPLACE INTO archive_revision VALUES (1,?)', crypto.randomUUID());
  db.exec('CREATE TABLE IF NOT EXISTS archive_metadata (id INTEGER PRIMARY KEY CHECK(id=1), updated_at TEXT NOT NULL)');
  const updatedAt = db.one(`INSERT INTO archive_metadata VALUES (1,?)
    ON CONFLICT(id) DO UPDATE SET updated_at=MAX(archive_metadata.updated_at,excluded.updated_at)
    RETURNING updated_at`, new Date(Date.now()).toISOString())?.updated_at;
  if (typeof updatedAt !== 'string') throw Error('Could not record the playtest archive modification time');
  return updatedAt;
}

function transaction<T>(db: PlaytestDatabase, operation: () => T, begin = 'BEGIN IMMEDIATE'): T {
  db.exec(begin);
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* SQLite may already have rolled back an I/O failure. */ }
    throw error;
  }
}

// Missing detail and a contradictory empty list are both history gaps in an old
// recording. The frame's settled Store remains a valid starting point after the gap.
function checkedStoreCommits(frame: PlaytestFrame, previous?: PlaytestObject) {
  if (frame.storeCommits?.length === 0 && previous && JSON.stringify(previous) !== JSON.stringify(frame.store)
    && playtestJSON(previous) !== playtestJSON(frame.store)) return;
  const commits = readPlaytestStoreCommits(frame);
  for (const commit of commits ?? []) {
    if (commit.operations && previous
      && playtestJSON(applyStoreOperations<{}>(previous, previous, commit.operations)) !== playtestJSON(commit.store))
      throw new PlaytestArchiveError('invalid_archive', 'Store operations conflict with the recorded commit at step ' + frame.step);
    previous = commit.store;
  }
  return commits;
}

// Normal writes without operations already passed the frame decoder. Avoid
// expanding every intermediate state a second time just to audit the transition.
function validStoreTransition(frame: PlaytestFrame, previous?: PlaytestObject) {
  const commits = frame.storeCommits;
  if (!commits) return false;
  if (commits.length && !commits.some(entry => entry.operations)) return true;
  return checkedStoreCommits(frame, previous) !== undefined;
}

function requireStoreTransition(frame: PlaytestFrame, previous?: PlaytestObject) {
  if (frame.storeCommits !== undefined && !validStoreTransition(frame, previous))
    throw Error('Empty Store commits conflict with the previous state at step ' + frame.step);
}

export class PlaytestArchive {
  // These tokens authorize one opened writer, never an imported file with the same path names.
  private readonly branchGenerations = new Map<string, string>();

  private generation(timeline: string, plan: object) {
    let token = this.branchGenerations.get(timeline);
    if (!token) this.branchGenerations.set(timeline, token = crypto.randomUUID());
    // Bind the proposed effect as well as the branch. A caller must not turn an
    // occupied-suffix preview into a destructive write by changing its intent.
    // node:sqlite returns a null-prototype row. Normalize it exactly as a Worker message would.
    const normalized = 'head' in plan ? { ...plan, head: { ...(plan.head as PlaytestPath) } } : plan;
    return pckMd5(new TextEncoder().encode(canonicalIdentityJson({ token, plan: normalized })));
  }

  private dataVersion() {
    const version = this.db.one('PRAGMA data_version')?.data_version;
    if (!Number.isSafeInteger(version)) throw Error('Missing SQLite data version');
    return Number(version);
  }

  private assertWriteSource(expected: PlaytestForkExpectation, source: PlaytestFramePosition) {
    const { generation, ...plan } = expected;
    if (expected.source.timeline !== source.timeline || expected.source.step !== source.step
      || expected.source.frameId !== source.frameId || generation !== this.generation(source.timeline, plan)
      || expected.dataVersion !== this.dataVersion())
      throw new PlaytestHeadChangedError('The selected playtest branch or archive writer changed');
  }

  private constructor(private readonly db: PlaytestDatabase, readonly header: PlaytestHeader,
    private version: PlaytestArchiveVersion, private readonly openedWithFrameIds: boolean, private readonly storeDeltas: boolean,
    private committedTime?: string) {}

  get schemaVersion() { return this.version; }
  get revision(): string | null {
    if (!this.db.one("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='archive_revision'")) return null;
    const token = this.db.one("SELECT token FROM archive_revision WHERE id=1 AND length(token)=36")?.token;
    if (typeof token !== 'string' || !isPlaytestFrameId(token) || token.startsWith('initial:'))
      throw new PlaytestArchiveError('invalid_archive', 'Invalid archive revision');
    return token;
  }
  get updatedAt() { return readArchiveUpdatedAt(this.db); }
  get committedUpdatedAt() { return this.committedTime; }
  get strictRolling() { return isStrictRolling(this.header); }
  get hasRollingRetention() {
    return this.version >= PLAYTEST_SCHEMA_VERSION
      ? !this.header.clip && declaresCheckpointRetention(this.header.contract)
      : this.version >= PLAYTEST_ROLLING_VERSION;
  }

  /** Use only with an SQLite backup created from this open archive's connection. */
  openBackup(db: PlaytestDatabase) {
    return new PlaytestArchive(db, this.header, this.version, this.openedWithFrameIds, this.storeDeltas);
  }

  private get stepLimit() {
    if (!this.header.clip && !this.header.derivedFrom && !this.header.retentionSteps
      && supportsStrictPlaytestRetention(this.header.contract)) return MAX_PLAYTEST_STEPS;
    return this.hasRollingRetention || this.header.clip ? Number.MAX_SAFE_INTEGER : MAX_PLAYTEST_STEPS;
  }

  branchWindow(override?: number) {
    if (this.strictRolling) {
      if (override !== undefined && override !== 0) throw Error('Strict rolling branches must retain their entire suffix');
      return 0;
    }
    return this.continuationWindow(override);
  }

  continuationWindow(override?: number) {
    const steps = override === undefined ? this.header.retentionSteps ?? 0 : override;
    if (steps === 0) return steps;
    if (!Number.isSafeInteger(steps) || steps < MAX_PLAYTEST_APPEND_FRAMES || steps > MAX_PLAYTEST_STEPS)
      throw Error('Invalid playtest retention window');
    if (this.header.clip) throw Error('Rolling retention requires independently replayable checkpoints');
    requireRollingRetention(this.header.contract);
    if (supportsStrictPlaytestRetention(this.header.contract) && (!this.strictRolling || steps !== this.header.retentionSteps))
      throw Error('Strict rolling requires a fixed recording window and Store retention period');
    return steps;
  }

  private write<T>(operation: () => T, fence?: PlaytestWriteFence): T {
    const version = this.version;
    let updatedAt: string | undefined;
    try {
      const result = transaction(this.db, () => {
        fence?.before();
        const previous = this.db.one('SELECT total_changes() AS count')?.count;
        const result = operation();
        if (this.db.one('SELECT total_changes() AS count')?.count !== previous) updatedAt = writeArchiveUpdatedAt(this.db);
        fence?.after(result as { through: number });
        return result;
      });
      if (updatedAt !== undefined) this.committedTime = updatedAt;
      return result;
    }
    catch (error) { this.version = version; throw error; }
  }

  private enableRetention(steps: number) {
    if (!steps || this.hasRollingRetention) return;
    this.db.exec(createPathRetention);
    this.db.exec('CREATE INDEX observations_by_frame ON observations(path,step)');
    this.db.exec('PRAGMA user_version=' + PLAYTEST_OPTIONAL_RETENTION_VERSION);
    this.version = PLAYTEST_OPTIONAL_RETENTION_VERSION;
  }

  /** The execution start may precede the clip's visible range. */
  get replayStart() { return this.replayStartFor('original'); }
  get visibleStart() { return this.visibleStartFor('original'); }

  replayStartFor(path: string) {
    if (!this.hasRollingRetention) return clipReplayStart(this.header.clip);
    return this.chain(path).at(-1)!.retainedFrom ?? 0;
  }

  visibleStartFor(path: string) {
    return this.startOf(this.chain(path));
  }

  static create(db: PlaytestDatabase, header: PlaytestHeader, schemaVersion?: PlaytestArchiveVersion) {
    verifyPlaytestHeader(header);
    if (header.retentionSteps !== undefined) requireRollingRetention(header.contract);
    schemaVersion ??= header.contract.archiveProtocol ?? (header.contract.storeHistoryMode === 'detailed' ? PLAYTEST_DETAILED_HISTORY_VERSION : PLAYTEST_SCHEMA_VERSION);
    if (schemaVersion !== legacyFullVersion && header.contract.storage)
      header = { ...header, frameStateEncoding: 'store-and-storage-v1' };
    if (schemaVersion === legacyFullVersion && header.frameStateEncoding) throw Error('Frame encoding requires a delta archive');
    if (!supportedArchiveVersion(schemaVersion)) throw Error('Unsupported playtest archive version');
    verifyArchiveVersion(header, schemaVersion);
    const cut = Math.max(0, clipReplayStart(header.clip) - 1);
    const json = JSON.stringify(header);
    if (playtestBytes(json) > metadataBytes) throw Error('Playtest metadata exceeds budget');
    const updatedAt = transaction(db, () => {
      db.exec(`
        PRAGMA application_id=${PLAYTEST_APPLICATION_ID};
        PRAGMA user_version=${schemaVersion};
        CREATE TABLE header (id INTEGER PRIMARY KEY CHECK(id=1), json TEXT NOT NULL);
        CREATE TABLE initial_project (id INTEGER PRIMARY KEY CHECK(id=1), json TEXT NOT NULL);
        CREATE TABLE assets (path TEXT PRIMARY KEY, sha256 TEXT NOT NULL, raw_size INTEGER NOT NULL,
          encoding TEXT NOT NULL, bytes BLOB NOT NULL);
        CREATE TABLE paths (id TEXT PRIMARY KEY, parent TEXT REFERENCES paths(id), cut INTEGER NOT NULL,
          state TEXT NOT NULL, through INTEGER NOT NULL, CHECK(cut>=0 AND through>=cut));
        CREATE TABLE frames (path TEXT NOT NULL REFERENCES paths(id), step INTEGER NOT NULL, json TEXT NOT NULL,
          ${schemaVersion !== legacyFullVersion ? 'store_kind TEXT NOT NULL, store_json TEXT NOT NULL,' : ''}
          PRIMARY KEY(path, step));
        CREATE TABLE observations (id INTEGER PRIMARY KEY, path TEXT NOT NULL REFERENCES paths(id), step INTEGER NOT NULL,
          kind TEXT NOT NULL, json TEXT NOT NULL);
      `);
      if (schemaVersion !== legacyFullVersion)
        db.exec("CREATE INDEX frames_full_store ON frames(path, step) WHERE store_kind='full'");
      if (schemaVersion >= PLAYTEST_ROLLING_VERSION)
        db.exec('CREATE INDEX observations_by_frame ON observations(path,step)');
      if (schemaVersion >= PLAYTEST_BRANCH_RETENTION_VERSION) db.exec(createPathRetention);
      db.exec(createFrameIds);
      if (schemaVersion === PLAYTEST_EXPERIMENTAL_VERSION) db.exec(createReplayFormat);
      db.exec('INSERT INTO header VALUES (1,?)', json);
      db.exec("INSERT INTO paths VALUES ('original',NULL,?,'recording',?)", cut, cut);
      return writeArchiveUpdatedAt(db);
    });
    return new PlaytestArchive(db, header, schemaVersion, true, schemaVersion !== legacyFullVersion, updatedAt);
  }

  static open(db: PlaytestDatabase) {
    const version = db.one('PRAGMA user_version')?.user_version;
    if (db.one('PRAGMA application_id')?.application_id !== PLAYTEST_APPLICATION_ID
      || !supportedArchiveVersion(version)
      || db.one('PRAGMA quick_check')?.quick_check !== 'ok') throw new PlaytestArchiveError('invalid_archive', 'Invalid or unsupported playtest archive');
    const fullFrames = 'path step json';
    const frameColumns = db.all('PRAGMA table_info(frames)').map(column => column.name).join(' ');
    const storeDeltas = version !== legacyFullVersion && (version !== PLAYTEST_OPTIONAL_RETENTION_VERSION || frameColumns !== fullFrames);
    for (const [name, columns] of Object.entries({
      header: 'id json', initial_project: 'id json', assets: 'path sha256 raw_size encoding bytes',
      paths: 'id parent cut state through', frames: storeDeltas ? fullFrames + ' store_kind store_json' : fullFrames,
      observations: 'id path step kind json',
      ...(version >= PLAYTEST_BRANCH_RETENTION_VERSION && { path_retention: 'path first' }),
    })) {
      const actual = db.all(`PRAGMA table_info(${name})`).map(column => column.name).join(' ');
      if (actual !== columns || db.one('SELECT type FROM sqlite_schema WHERE name=?', name)?.type !== 'table')
        throw new PlaytestArchiveError('invalid_archive', 'Invalid playtest archive table ' + name);
    }
    if (version === PLAYTEST_EXPERIMENTAL_VERSION && (db.one("SELECT type FROM sqlite_schema WHERE name='replay_format'")?.type !== 'table'
      || db.one('SELECT digest_version FROM replay_format WHERE id=1')?.digest_version !== 1))
      throw new PlaytestArchiveError('invalid_archive', 'Missing experimental replay format descriptor');
    if (version >= PLAYTEST_DETAILED_HISTORY_VERSION && db.one("SELECT 1 FROM sqlite_schema WHERE name='store_history'"))
      throw new PlaytestArchiveError('invalid_archive', 'Unsupported draft Store history format');
    const source = db.one('SELECT json FROM header WHERE id=1 AND length(CAST(json AS BLOB))<=?', metadataBytes)?.json;
    if (typeof source !== 'string') throw Error('Missing playtest header');
    let header: PlaytestHeader;
    try {
      const value: unknown = JSON.parse(source);
      verifyPlaytestHeader(value);
      verifyArchiveVersion(value, version);
      if (!storeDeltas && value.frameStateEncoding) throw Error('Frame encoding requires a delta archive');
      header = value;
    } catch { throw new PlaytestArchiveError('invalid_identity', 'Invalid playtest archive header'); }
    const frameIds = db.one("SELECT type FROM sqlite_schema WHERE name='frame_ids'");
    if (frameIds && (frameIds.type !== 'table'
      || db.all('PRAGMA table_info(frame_ids)').map(column => column.name).join(' ') !== 'path step frame_id'
      || db.one(`SELECT 1 FROM frame_ids i LEFT JOIN frames f ON f.path=i.path AND f.step=i.step
        WHERE f.path IS NULL OR typeof(i.frame_id)<>'text' OR length(i.frame_id)<>36 LIMIT 1`)))
      throw new PlaytestArchiveError('invalid_archive', 'Invalid playtest frame identities');
    const updatedAt = readArchiveUpdatedAt(db);
    const archive = new PlaytestArchive(db, header, version, frameIds !== undefined, storeDeltas, updatedAt);
    if (db.one('SELECT 1 FROM pragma_foreign_key_check LIMIT 1') ||
        db.one(`SELECT 1 FROM frames f LEFT JOIN paths p ON f.path=p.id
          WHERE p.id IS NULL OR typeof(f.step)<>'integer' OR f.step<=p.cut OR f.step>p.through LIMIT 1`) ||
        db.one(`SELECT 1 FROM observations o LEFT JOIN paths p ON o.path=p.id
          WHERE p.id IS NULL OR typeof(o.id)<>'integer' OR o.id<=0 OR typeof(o.step)<>'integer' OR o.step<0 OR o.step>p.through
            OR typeof(o.kind)<>'text' OR length(o.kind)>80 OR typeof(o.json)<>'text'
            OR length(CAST(o.json AS BLOB))>? OR NOT json_valid(o.json) LIMIT 1`, maxObservationBytes))
      throw new PlaytestArchiveError('invalid_archive', 'Invalid playtest event ownership, encoding or budget');
    const paths = archive.paths();
    archive.branchLabels(paths);
    if (!paths.some(path => path.id === 'original')) throw Error('Missing original timeline');
    if (header.clip && (paths.length !== 1 || paths[0].through !== header.clip.last || paths[0].state !== 'complete'))
      throw new PlaytestArchiveError('invalid_archive', 'Playtest clip does not match its declared range');
    if (header.derivedFrom && paths.some(path => path.through < header.derivedFrom!.first))
      throw new PlaytestArchiveError('invalid_archive', 'Derived playtest path ends before its visible start');
    if (header.derivedFrom && paths.find(path => path.id === 'original')?.cut !== Math.max(0, clipReplayStart(header.derivedFrom) - 1))
      throw new PlaytestArchiveError('invalid_archive', 'Derived playtest execution root differs from its source');
    const baseline = header.clip?.first ?? archive.originalRetainedStart(paths);
    if (baseline && db.one('SELECT 1 FROM observations WHERE step<? LIMIT 1', baseline))
      throw new PlaytestArchiveError('invalid_archive', 'Playtest observations are outside the retained range');
    if (version >= PLAYTEST_BRANCH_RETENTION_VERSION && db.one(`SELECT 1 FROM path_retention r LEFT JOIN paths p ON p.id=r.path
      WHERE p.id IS NULL OR typeof(r.first)<>'integer' OR r.first<=1 OR r.first>p.through LIMIT 1`))
      throw new PlaytestArchiveError('invalid_archive', 'Invalid playtest timeline retention');
    for (const entry of paths) archive.chain(entry.id, paths);
    if (archive.strictRolling) {
      const root = paths.find(path => path.id === 'original')!;
      if (root.cut !== 0 || paths.some(path => path !== root && (root.state !== 'complete'
        || path.retainedFrom !== root.retainedFrom || path.cut < root.visibleStart!)))
        throw new PlaytestArchiveError('invalid_archive', 'Invalid strict rolling timeline');
    }
    const target = header.clip?.feedbackTarget;
    if (target) {
      try { archive.feedbackById('original', target.feedbackId, target); }
      catch { throw new PlaytestArchiveError('invalid_archive', '回放片段的分享定位与反馈记录不匹配'); }
    }
    return archive;
  }

  /** Validate each owned frame once. Missing detail and old false-empty receipts
   * are counted as gaps without invalidating the settled frames of a legacy archive. */
  async auditFrames({ check = () => {}, yieldPage = () => {} }: { check?: () => void; yieldPage?: () => void | Promise<void> } = {}) {
    const paths = this.paths();
    const coverage = this.version >= PLAYTEST_BRANCH_RETENTION_VERSION ? this.timelineCoverage(paths) : undefined;
    let historyGaps = 0;
    for (const entry of paths) {
      const ranges = coverage ? coverage.get(entry.id) ?? [] : [{ from: entry.cut + 1, to: entry.through }];
      let count = 0;
      for (const { from, to } of ranges) {
        const start = Math.max(from, entry.cut + 1);
        count += Math.max(0, to - start + 1);
        // The inherited cut is an input only if this interval still includes it.
        let previous = start <= to && start > 1 && entry.parent && start === entry.cut + 1 && (!coverage || from < start)
          ? this.ownedFrames(this.chain(entry.id, paths), start - 1, start - 1)[0].frame : undefined;
        for (let first = start; first <= to; first += 128) {
          check();
          const frames = this.readOwnFrames(entry.id, first, Math.min(first + 127, to));
          if (this.header.contract.version === 2) {
            const ids = this.frameCoordinates(this.chain(entry.id, paths), first, frames.at(-1)!.step);
            if (ids.length !== frames.length || ids.some(item => item.ownerPath !== entry.id || !item.frameId))
              throw new PlaytestArchiveError('invalid_archive', 'Missing or misplaced recorded frame identity');
          }
          if (previous) this.validateInputClock(frames[0], previous);
          for (const frame of frames) {
            assertPlaytestPointerFrame(this.header.contract, this.header.initial, frame, previous);
            if (!this.hasHistory(entry.id, frame, frame.step === 1 ? this.header.initial.store : previous?.store)) historyGaps++;
            previous = frame;
          }
          await yieldPage();
        }
      }
      if (coverage && this.db.one('SELECT count(*) AS count FROM frames WHERE path=?', entry.id)?.count !== count)
        throw new PlaytestArchiveError('invalid_archive', 'Playtest archive has frames outside its timeline windows');
      if (coverage) {
        for (const { from, to } of unreferencedSteps({ from: 0, to: entry.through }, ranges)) {
          if (this.db.one('SELECT 1 FROM observations WHERE path=? AND step BETWEEN ? AND ? LIMIT 1', entry.id, from, to))
            throw new PlaytestArchiveError('invalid_archive', 'Playtest archive has observations outside its timeline windows');
        }
      }
    }
    check();
    return { historyGaps };
  }

  /** Check records and execution in this environment. Standalone exports must also have no shared assets. */
  async validatePortable({ check = () => {}, assetsAlreadyVerified = false, onAsset, yieldPage = () => {} }: {
    check?: () => void;
    assetsAlreadyVerified?: boolean;
    onAsset?: AssetVisitor;
    yieldPage?: () => void | Promise<void>;
  } = {}) {
    await this.validateRecording({ check, yieldPage });
    await this.validateExecution({ check, assetsAlreadyVerified, onAsset, yieldPage });
  }

  /** Validate frame data independently of the assets that will execute it. */
  async validateRecording({ check = () => {}, yieldPage = () => {} }: {
    check?: () => void;
    yieldPage?: () => void | Promise<void>;
  } = {}) {
    const project = this.project();
    if (!project) throw new PlaytestArchiveError('invalid_archive', 'Playtest project snapshot is missing');
    try { const parsed: unknown = JSON.parse(project); if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error(); }
    catch { throw new PlaytestArchiveError('invalid_archive', 'Invalid playtest project snapshot'); }
    if (this.strictRolling) {
      // P is a physical Store baseline, never a public checkpoint.
      const first = this.replayStart;
      if (first) {
        const root = this.replayFrames('original', first, first)[0];
        if (!root.storeCommits?.length || !validPlaytestCheckpoint(root, this.header.contract) || !playtestPointerRoot(root))
          throw new PlaytestArchiveError('invalid_archive', 'Invalid strict rolling baseline');
      }
    } else if (this.version >= PLAYTEST_BRANCH_RETENTION_VERSION) {
      for (const path of this.paths()) { check(); this.clipCheckpoint(path.id); }
    } else this.clipCheckpoint();
    await this.auditFrames({ check, yieldPage });
  }

  /** Check the archive budget and declared packs without loading the local engine cache. */
  async validatePackReceipts() {
    const { compiled, artifactSet, artifactId, buildKey, releaseId, packs } = this.header;
    if (compiled.buildKey !== buildKey || compiled.artifactId !== artifactId || compiled.engineReleaseId !== releaseId
      || (artifactSet ? artifactSet.artifactSetId !== artifactId : compiled.packSha256 !== packs[0] || packs.length !== 1))
      throw new PlaytestArchiveError('invalid_identity', 'Playtest build identity differs');
    const assets = this.assetEntries();
    if (assets.length > 2048 || assets.reduce((sum, asset) => sum + asset.byteLength, 0) > MAX_PLAYTEST_FILE_BYTES)
      throw new PlaytestArchiveError('invalid_archive', 'Invalid playtest asset table');
    const entries = new Map(assets.map(entry => [entry.path, entry]));
    if (artifactSet) {
      const { artifactSetId, ...identity } = artifactSet as unknown as ArtifactSetManifest;
      if (!identity.bootstrap || !Array.isArray(identity.resources) || await createArtifactSetIdentity(identity) !== artifactSetId)
        throw new PlaytestArchiveError('invalid_identity', 'Playtest artifact set identity differs');
      const packReceipts = [identity.bootstrap, ...identity.resources];
      if (packReceipts.length !== packs.length || new Set(packReceipts.map(pack => pack?.sha256)).size !== packs.length
        || packReceipts.some(pack => !pack || !packs.includes(pack.sha256) || !Number.isSafeInteger(pack.bytes) || pack.bytes < 1))
        throw new PlaytestArchiveError('invalid_identity', 'Playtest artifact set pack closure differs');
      for (const pack of packReceipts) requireAsset(entries, 'packs/' + pack.sha256 + '.pck', pack.sha256, pack.bytes);
    } else requireAsset(entries, 'packs/' + packs[0] + '.pck', packs[0]);
    return entries;
  }

  /** Verify assets required to execute the recorded build independently of the editable source and frame data. */
  async validateExecution({ check = () => {}, assetsAlreadyVerified = false, onAsset, assetReader, yieldPage = () => {} }: {
    check?: () => void;
    assetsAlreadyVerified?: boolean;
    onAsset?: AssetVisitor;
    assetReader?: (path: string) => Promise<PlaytestAsset>;
    yieldPage?: () => void | Promise<void>;
  } = {}) {
    const { releaseId, descriptorHash, candidateId } = this.header;
    const entries = await this.validatePackReceipts();
    const readAsset = async (path: string) => {
      if (!assetReader) return this.readAsset(path, assetsAlreadyVerified);
      const asset = await assetReader(path);
      const entry = entries.get(path);
      if (!entry || asset.path !== path || asset.sha256 !== entry.sha256 || asset.bytes.byteLength !== entry.byteLength)
        throw new PlaytestArchiveError('corrupt_asset', 'Playtest asset receipt differs for ' + path);
      if (!assetsAlreadyVerified && await playtestDigest(asset.bytes) !== asset.sha256)
        throw new PlaytestArchiveError('corrupt_asset', 'Playtest asset digest differs for ' + path);
      return asset;
    };
    check();
    requireAsset(entries, 'engine-release.json', descriptorHash);
    requireAsset(entries, 'manifest.json', candidateId);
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
    const runtime = playtestRuntimeAssets(release, site);
    const engine = new Set(['manifest.json', 'engine-release.json', ...runtime.map(entry => entry.path)]);
    const isEngine = (path: string) => engine.has(path) && !path.startsWith('packs/');
    for (const asset of entries.values()) {
      if (asset.encoding === 'shared' && !isEngine(asset.path))
        throw new PlaytestArchiveError('invalid_archive', 'Only engine assets may be shared');
    }
    for (const entry of runtime) requireAsset(entries, entry.path, entry.sha256, entry.bytes);

    for (const { path, encoding } of entries.values()) {
      // Only external bytes can change independently of a verified database.
      if (assetsAlreadyVerified && !onAsset && encoding !== 'shared') continue;
      check();
      const asset = path === releaseAsset.path ? releaseAsset : path === manifestAsset.path ? manifestAsset : await readAsset(path);
      const mode = encoding === 'shared' ? 'shared' : 'portable';
      await onAsset?.(asset, isEngine(path) ? mode : undefined);
      await yieldPage();
    }
    check();
  }

  setProject(document: string) {
    if (playtestBytes(document) > MAX_PROJECT_DOCUMENT_BYTES) throw Error('Playtest project snapshot exceeds budget');
    this.write(() => this.db.exec('INSERT INTO initial_project VALUES (1,?)', document));
  }

  project(): string | null {
    const value = this.db.one('SELECT json FROM initial_project WHERE id=1 AND length(CAST(json AS BLOB))<=?', MAX_PROJECT_DOCUMENT_BYTES)?.json;
    return typeof value === 'string' ? value : null;
  }

  private savedPlayhead(): PlaytestFramePosition | undefined {
    const table = this.db.one("SELECT type FROM sqlite_schema WHERE name='export_playhead'");
    if (!table) return undefined;
    const invalid = () => new PlaytestArchiveError('invalid_archive', 'Invalid playtest archive playhead');
    if (table.type !== 'table' || this.db.all('PRAGMA table_info(export_playhead)').map(column => column.name).join(' ') !== 'id timeline step frame_id')
      throw invalid();
    const rows = this.db.all('SELECT id, substr(timeline,1,81) AS timeline, step, substr(frame_id,1,89) AS frameId FROM export_playhead LIMIT 2');
    const [row] = rows;
    if (rows.length !== 1 || row.id !== 1 || typeof row.timeline !== 'string' || !pathPattern.test(row.timeline)
      || typeof row.step !== 'number' || !Number.isSafeInteger(row.step) || row.step < 0
      || row.frameId !== null && !isPlaytestFrameId(row.frameId)
      || (row.step === 0 ? row.frameId !== 'initial:' + this.header.recordingRun.runId : row.frameId?.startsWith('initial:')))
      throw invalid();
    return { timeline: row.timeline, step: row.step, frameId: row.frameId ?? undefined };
  }

  exportedPlayhead(): PlaytestFrameTarget | undefined {
    const saved = this.savedPlayhead();
    if (!saved) return undefined;
    const path = this.paths().find(path => path.id === saved.timeline);
    if (!path || saved.step > path.through || saved.step < this.visibleStartFor(path.id)) return undefined;
    try {
      const target = this.frameTarget(saved.timeline, saved.step, saved.frameId);
      return target.frameId === saved.frameId ? target : undefined;
    } catch (error) {
      if (error instanceof PlaytestArchiveError && error.code === 'frame_unavailable') return undefined;
      throw error;
    }
  }

  setExportedPlayhead({ timeline, step, frameId }: PlaytestFramePosition) {
    const target = this.frameTarget(timeline, step, frameId);
    this.db.exec('CREATE TABLE export_playhead (id INTEGER PRIMARY KEY CHECK(id=1), timeline TEXT NOT NULL, step INTEGER NOT NULL, frame_id TEXT)');
    this.db.exec('INSERT INTO export_playhead VALUES (1,?,?,?)', target.timeline, target.step, target.frameId ?? null);
  }

  clearExportedPlayhead() { this.db.exec('DROP TABLE IF EXISTS export_playhead'); }

  private branchLabels(paths: readonly PlaytestPath[]) {
    const labels = new Map<string, Pick<PlaytestPath, 'label' | 'createdFrom'>>();
    if (!this.db.one("SELECT 1 FROM sqlite_schema WHERE name='branch_labels'")) return labels;
    const invalid = () => new PlaytestArchiveError('invalid_archive', 'Invalid playtest branch labels');
    const names = new Set<string>();
    if (this.db.one("SELECT type FROM sqlite_schema WHERE name='branch_labels'")?.type !== 'table'
      || this.db.all('PRAGMA table_info(branch_labels)').map(c => c.name).join(' ') !== 'path label source step frame_id operation') throw invalid();
    for (const row of this.db.all(`SELECT substr(path,1,81) AS path, substr(label,1,33) AS label, substr(source,1,81) AS source,
        step, substr(frame_id,1,89) AS frame_id, substr(operation,1,9) AS operation FROM branch_labels LIMIT 129`)) {
      const { source: timeline, step, frame_id: frameId, operation } = row;
      if (typeof row.path !== 'string' || row.path === 'original' || !paths.some(p => p.id === row.path) || labels.has(row.path)
        || typeof row.label !== 'string' || names.has(row.label) || paths.some(p => p.id === row.label)
        || typeof timeline !== 'string' || !pathPattern.test(timeline) || timeline === row.path
        || typeof step !== 'number' || !Number.isSafeInteger(step) || step < 0 || !isPlaytestFrameId(frameId)
        || (step === 0) !== frameId.startsWith('initial:') || operation !== 'archive' && operation !== 'parked') throw invalid();
      let name: string;
      try { name = playtestBranchLabel(row.label); } catch { throw invalid(); }
      if (name !== row.label) throw invalid();
      labels.set(row.path, { label: name, createdFrom: { timeline, step, frameId, operation } });
      names.add(name);
    }
    return labels;
  }

  private removeBranchLabel(timeline: string) {
    if (this.db.one("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='branch_labels'"))
      this.db.exec('DELETE FROM branch_labels WHERE path=?', timeline);
  }

  branchState() {
    const paths = this.paths();
    const labels = this.branchLabels(paths);
    for (const path of paths) Object.assign(path, labels.get(path.id));
    const stored = this.db.one("SELECT type FROM sqlite_schema WHERE name='archive_checkout'");
    const columns = stored?.type === 'table' && this.db.all('PRAGMA table_info(archive_checkout)').map(column => column.name).join(' ');
    const rows = columns === 'id timeline' ? this.db.all('SELECT id, substr(timeline,1,81) AS timeline FROM archive_checkout LIMIT 2') : [];
    const saved = rows.length === 1 && rows[0].id === 1 ? rows[0].timeline : undefined;
    const active = paths.find(item => item.id === (stored ? saved : 'original'));
    return { activeTimeline: active?.id ?? null, needsRepair: !!stored && !active, branches: paths };
  }

  resolveTimeline(timeline?: string) {
    if (timeline !== undefined) return timeline;
    const { activeTimeline, needsRepair } = this.branchState();
    if (needsRepair) throw new PlaytestArchiveError('not_ready', 'Repair the active playtest branch using branches checkout or specify --timeline');
    return activeTimeline ?? 'original';
  }

  private saveCheckout(timeline: string) {
    const stored = this.db.one("SELECT type FROM sqlite_schema WHERE name='archive_checkout'");
    if (stored?.type === 'table') this.db.exec('DROP TABLE archive_checkout');
    if (stored?.type === 'view') this.db.exec('DROP VIEW archive_checkout');
    if (this.db.one("SELECT name FROM sqlite_schema WHERE type='table' AND name='export_playhead'")) this.clearExportedPlayhead();
    this.db.exec('CREATE TABLE archive_checkout (id INTEGER PRIMARY KEY CHECK(id=1), timeline TEXT NOT NULL)');
    this.db.exec('INSERT OR REPLACE INTO archive_checkout VALUES (1,?)', timeline);
  }

  checkoutBranch(timeline: string) {
    this.requireContinuable();
    return this.write(() => {
      const branch = this.paths().find(path => path.id === timeline);
      if (!branch) throw new PlaytestArchiveError('frame_unavailable', 'Playtest branch does not exist');
      const head = branch.through ? this.frameTarget(timeline, branch.through) : null;
      this.saveCheckout(timeline);
      return { ...this.branchState(), head: head && { timeline, step: head.step, frameId: head.frameId } };
    });
  }

  // CLI plans are intentionally portable to a freshly copied database. Browser
  // confirmations instead bind the open writer and the feedback about to be lost.
  planBranchDeletion(timeline: string, bindWriter = false) {
    this.requireContinuable();
    const state = this.branchState();
    const branch = state.branches.find(path => path.id === timeline);
    if (!branch) throw new PlaytestArchiveError('frame_unavailable', 'Playtest branch does not exist');
    if (state.needsRepair || timeline === 'original' || timeline === state.activeTimeline)
      throw new PlaytestArchiveError('not_ready', 'Only an inactive branch can be deleted');
    const children = state.branches.filter(path => path.parent === timeline).sort((left, right) => right.cut - left.cut);
    const promote = children[0];
    const throughShared = promote?.cut ?? -1;
    const revision = pckMd5(new TextEncoder().encode(JSON.stringify([
      this.header.recordingRun, this.revision, this.updatedAt, this.savedPlayhead(), state,
    ])));
    return { timeline, through: branch.through, revision,
      ...(bindWriter && { writer: this.generation(timeline, { operation: 'delete', dataVersion: this.dataVersion(),
        ...this.suffixFeedback(timeline, throughShared),
        children: children.map(child => this.generation(child.id, { operation: 'reparent', timeline })) }) }),
      frameId: branch.through ? this.frameTarget(timeline, branch.through).frameId ?? null : null,
      frames: Number(this.db.one('SELECT count(*) AS total FROM frames WHERE path=? AND step>?', timeline, throughShared)?.total),
      observations: Number(this.db.one('SELECT count(*) AS total FROM observations WHERE path=? AND step>?', timeline, throughShared)?.total),
      children: children.map(child => ({ timeline: child.id, cut: child.cut })),
    };
  }

  /**
   * Only these two physical owners can exchange rows. Compare their logical
   * projections, not physical path names. One pass over the rows covers all
   * surviving descendants (including grandchildren with earlier cuts).
   */
  private reparentEvidence(removed: string, promoted: string) {
    const paths = this.paths();
    const owners = [removed, promoted];
    const windows: { path: string; from: number; to: number; viewer: string }[] = [];
    const survivors = [];
    for (const path of paths) {
      if (path.id === removed) continue;
      const chain = this.chain(path.id, paths);
      if (!chain.some(item => owners.includes(item.id))) continue;
      survivors.push([path.id, path.retainedFrom, path.through, path.state]);
      for (const window of this.observationWindows(chain, path.retainedFrom ?? 0)) {
        if (owners.includes(window.path)) windows.push({ ...window, viewer: path.id });
      }
    }
    // Hash fixed-size batches of visible rows, independent of ownership, SQL
    // page boundaries and discarded rows. Include observation IDs to preserve
    // pagination order, and the entire payload (also for non-feedback events).
    const encode = new TextEncoder();
    let digest = pckMd5(encode.encode(JSON.stringify(survivors)));
    let budget = MAX_PLAYTEST_FILE_BYTES;
    const batch: unknown[] = [];
    const flush = () => {
      digest = pckMd5(encode.encode(digest + JSON.stringify(batch)));
      batch.length = 0;
    };
    const record = (row: Record<string, unknown>) => {
      if (typeof row.json !== 'string' || typeof row.step !== 'number' || row.store_json === null)
        throw new PlaytestArchiveError('invalid_archive', 'Invalid data in playtest branch deletion');
      budget -= playtestBytes(row.json) + (typeof row.store_json === 'string' ? playtestBytes(row.store_json) : 0) + 1;
      if (budget < 0) throw new PlaytestArchiveError('unsupported', 'Branch deletion exceeds the verification budget');
      const step = row.step;
      const viewers = windows.filter(w => w.path === row.path && w.from <= step && step <= w.to).map(w => w.viewer);
      if (!viewers.length) return;
      const { path: _owner, ...data } = row;
      batch.push([viewers, data]);
      if (batch.length === 64) flush();
    };
    // Frames owned by the removed path precede the promoted child's own
    // frames. After the transfer both ranges live under the promoted path.
    const ids = this.hasFrameIds();
    for (const owner of owners) {
      let cursor = 0;
      for (;;) {
        const rows = this.db.all(`SELECT f.path,f.step,
          CASE WHEN length(CAST(f.json AS BLOB))<=${playtestFrameBudget(this.header.contract)} THEN f.json END AS json
          ${this.storeDeltas ? `, f.store_kind, CASE WHEN length(CAST(f.store_json AS BLOB))<=${playtestFrameBudget(this.header.contract) + 2}
            THEN f.store_json END AS store_json` : ''}
          ${ids ? ', i.frame_id' : ''} FROM frames f
          ${ids ? 'LEFT JOIN frame_ids i ON i.path=f.path AND i.step=f.step' : ''}
          WHERE f.path=? AND f.step>? ORDER BY f.step LIMIT 64`, owner, cursor);
        for (const row of rows) record(row);
        if (rows.length < 64) break;
        cursor = Number(rows.at(-1)!.step);
      }
    }
    let cursor = 0;
    for (;;) {
      const rows = this.db.all(`SELECT id,path,step,kind,
        CASE WHEN length(CAST(json AS BLOB))<=? THEN json END AS json
        FROM observations NOT INDEXED WHERE id>? AND path IN (?,?) ORDER BY id LIMIT 64`,
        maxObservationBytes, cursor, removed, promoted);
      for (const row of rows) record(row);
      if (rows.length < 64) break;
      cursor = Number(rows.at(-1)!.id);
    }
    if (batch.length) flush();
    return digest;
  }

  deleteBranch(expected: ReturnType<PlaytestArchive['planBranchDeletion']>) {
    const removed = this.write(() => {
      const plan = this.planBranchDeletion(expected.timeline, expected.writer !== undefined);
      if (plan.revision !== expected.revision || plan.writer !== expected.writer || plan.through !== expected.through || plan.frameId !== expected.frameId
        || plan.frames !== expected.frames || plan.observations !== expected.observations
        || playtestJSON(plan.children) !== playtestJSON(expected.children ?? []))
        throw new PlaytestArchiveError('not_ready', 'Playtest branch changed after planning deletion');
      if (this.savedPlayhead()?.timeline === plan.timeline) this.clearExportedPlayhead();
      const paths = this.paths();
      const chain = this.chain(plan.timeline, paths);
      const { parent, cut, retainedFrom } = chain.at(-1)!;
      const promoted = plan.children[0];
      const before = promoted && this.reparentEvidence(plan.timeline, promoted.timeline);
      if (promoted) {
        // The child with the furthest fork already inherits the whole shared prefix.
        // Transfer physical ownership once so every surviving reference keeps the same frame IDs.
        this.db.exec('PRAGMA defer_foreign_keys=ON');
        this.db.exec('UPDATE frames SET path=? WHERE path=? AND step<=?', promoted.timeline, plan.timeline, promoted.cut);
        // SQLite bindings can have foreign_keys disabled. Keep ownership explicit there too.
        if (this.hasFrameIds()) this.db.exec('UPDATE frame_ids SET path=? WHERE path=? AND step<=?', promoted.timeline, plan.timeline, promoted.cut);
        this.db.exec('UPDATE observations SET path=? WHERE path=? AND step<=?', promoted.timeline, plan.timeline, promoted.cut);
        // The child can fork inside the prefix that the removed path itself inherited.
        this.db.exec('UPDATE paths SET parent=?, cut=? WHERE id=?', parent, Math.min(cut, promoted.cut), promoted.timeline);
        for (const child of plan.children.slice(1)) this.db.exec('UPDATE paths SET parent=? WHERE id=?', promoted.timeline, child.timeline);
      }
      if (this.version >= PLAYTEST_BRANCH_RETENTION_VERSION) {
        const survivors = this.paths().filter(path => path.id !== plan.timeline);
        const windows = [...this.observationWindows(chain, retainedFrom ?? 0)];
        if (promoted) windows.push({ path: promoted.timeline, from: 0, to: promoted.cut });
        this.removeUnreferenced(
          windows,
          this.timelineCoverage(survivors),
        );
        this.db.exec('DELETE FROM path_retention WHERE path=?', plan.timeline);
      }
      if (this.hasFrameIds()) this.db.exec('DELETE FROM frame_ids WHERE path=?', plan.timeline);
      this.db.exec('DELETE FROM observations WHERE path=?', plan.timeline);
      this.db.exec('DELETE FROM frames WHERE path=?', plan.timeline);
      this.removeBranchLabel(plan.timeline);
      this.db.exec('DELETE FROM paths WHERE id=?', plan.timeline);
      if (promoted && this.db.one('SELECT 1 FROM pragma_foreign_key_check LIMIT 1'))
        throw new PlaytestArchiveError('invalid_archive', 'Playtest branch deletion left an invalid frame or branch reference');
      if (promoted && this.reparentEvidence(plan.timeline, promoted.timeline) !== before)
        throw new PlaytestArchiveError('not_ready', 'Deleting this branch would change surviving frames or observation visibility');
      return plan;
    });
    // Invalidate only after COMMIT. Recreating a pure inherited branch can reuse all of its frame IDs.
    this.branchGenerations.delete(removed.timeline);
    for (const child of removed.children) this.branchGenerations.delete(child.timeline);
    return removed;
  }

  paths(): PlaytestPath[] {
    const paths = this.storedPaths();
    if (this.strictRolling) {
      const original = paths.find(path => path.id === 'original');
      if (!original) throw new PlaytestArchiveError('invalid_archive', 'Missing original timeline');
      const visible = this.windowStart([original], this.header.retentionSteps!);
      for (const path of paths) path.visibleStart = visible;
    }
    return paths;
  }

  private storedPaths(): PlaytestPath[] {
    const found = this.hasRollingRetention && this.version >= PLAYTEST_BRANCH_RETENTION_VERSION
      ? this.db.all('SELECT id,parent,cut,state,through,first AS retainedFrom FROM paths LEFT JOIN path_retention ON path=id ORDER BY id LIMIT 129')
      : this.db.all('SELECT id,parent,cut,state,through FROM paths ORDER BY id LIMIT 129');
    if (found.length > 128) throw Error('Too many playtest paths');
    const paths = found.map(row => {
      const value = row as unknown as PlaytestPath;
      if (typeof value.id !== 'string' || !pathPattern.test(value.id) || value.parent !== null && !pathPattern.test(value.parent)
        || !Number.isSafeInteger(value.cut) || !Number.isSafeInteger(value.through) || value.cut < 0
        || value.through < value.cut || value.through > this.stepLimit
        || !/^[a-z-]{1,40}$/.test(value.state)) throw Error('Invalid playtest path');
      return value;
    });
    if (!this.hasRollingRetention) return paths;
    const baseline = this.originalRetainedStart(paths);
    return paths.map(path => {
      const retainedFrom = path.retainedFrom ?? baseline;
      if (!Number.isSafeInteger(retainedFrom) || retainedFrom < baseline || retainedFrom > path.through)
        throw new PlaytestArchiveError('invalid_archive', 'Invalid playtest timeline retention');
      return { ...path, retainedFrom };
    });
  }

  private originalRetainedStart(paths: PlaytestPath[]) {
    if (!this.hasRollingRetention) return 0;
    const cut = paths.find(path => path.id === 'original')?.cut ?? 0;
    return cut > 0 ? cut + 1 : 0;
  }

  private chain(id: string, entries = this.storedPaths()) {
    const paths = new Map(entries.map(path => [path.id, path]));
    const chain: PlaytestPath[] = [];
    const seen = new Set<string>();
    let current = paths.get(id);
    if (!current) throw Error('Unknown playtest path');
    while (current) {
      if (seen.has(current.id)) throw Error('Cyclic playtest path');
      seen.add(current.id);
      chain.push(current);
      if (current.parent === null) {
        const cut = Math.max(0, clipReplayStart(this.header.clip) - 1);
        const rootCut = current.cut;
        if (current.id !== 'original' || (!this.hasRollingRetention ? rootCut !== cut
          : rootCut > 0 && (current.through === rootCut || chain.slice(0, -1).some(path => path.cut <= rootCut))))
          throw Error('Invalid original timeline');
        break;
      }
      const parent = paths.get(current.parent);
      if (!parent || current.cut > parent.through) throw Error('Missing playtest parent prefix');
      current = parent;
    }
    return chain.reverse();
  }

  private *observationWindows(chain: PlaytestPath[], from: number, end = chain.at(-1)!.through) {
    for (let i = chain.length - 1; i >= 0 && from <= end; i--) {
      const { id, cut } = chain[i];
      yield { path: id, from, to: end };
      end = Math.min(end, cut);
    }
  }

  private timelineCoverage(paths: PlaytestPath[], excludedPath?: string) {
    const coverage = new Map<string, StepRange[]>();
    for (const path of paths) {
      if (path.id === excludedPath) continue;
      for (const { path: owner, from, to } of this.observationWindows(this.chain(path.id, paths), path.retainedFrom ?? 0)) {
        if (!coverage.has(owner)) coverage.set(owner, []);
        coverage.get(owner)!.push({ from, to });
      }
    }
    for (const [owner, ranges] of coverage) {
      const merged: StepRange[] = [];
      for (const range of ranges.sort((a, b) => a.from - b.from)) {
        const last = merged.at(-1);
        if (last && range.from <= last.to + 1) last.to = Math.max(last.to, range.to);
        else merged.push(range);
      }
      coverage.set(owner, merged);
    }
    return coverage;
  }

  private requireForkParent(parent: string) {
    if (this.strictRolling && this.chain(parent).at(-1)!.state !== 'complete')
      throw new PlaytestArchiveError('not_ready', 'Strict rolling requires a completed parent timeline');
  }

  private inheritRetention(id: string, parent: string) {
    this.requireForkParent(parent);
    if (this.version < PLAYTEST_BRANCH_RETENTION_VERSION) return;
    const first = this.replayStartFor(parent);
    if (first > 1) this.db.exec('INSERT INTO path_retention VALUES (?,?)', id, first);
  }

  requireContinuable() {
    if (this.header.clip) throw new PlaytestArchiveError('clip_read_only', 'Continue play from the source archive of this clip');
  }

  // A legacy path ID is also its display name. It must not shadow a named branch.
  private requireBranchSlot(id: string, branches = this.branchState().branches) {
    if (branches.length >= 128) throw Error('Branch exceeds capacity');
    if (branches.some(path => path.id === id || path.label === id)) throw Error('Duplicate playtest branch name');
    return branches;
  }

  private insertBranch(id: string, source: { timeline: string; step?: number; frameId?: string }, branches?: PlaytestPath[]) {
    const parent = this.requireBranchSlot(id, branches).find(path => path.id === source.timeline);
    if (!parent) throw new PlaytestArchiveError('frame_unavailable', 'Playtest branch does not exist');
    const target = this.frameTarget(parent.id, source.step ?? (source.frameId === undefined ? parent.through : undefined), source.frameId);
    this.db.exec("INSERT INTO paths VALUES (?,?,?,'complete',?)", id, parent.id, target.step, target.step);
    this.inheritRetention(id, parent.id);
    return { timeline: id, step: target.step, frameId: target.frameId };
  }

  /** Legacy API publishes a reference without changing selection. */
  createBranch(id: string, source: { timeline: string; step?: number; frameId?: string }) {
    this.requireContinuable();
    if (typeof id !== 'string' || !pathPattern.test(id) || id === 'original') throw Error('Invalid playtest branch');
    return this.write(() => {
      const head = this.insertBranch(id, source);
      return { ...this.branchState(), head };
    });
  }

  /** Publish the inherited frame. The verified host may arm capture after this transaction. */
  createAndCheckoutBranch(name: string | undefined, source: { timeline?: string; step?: number; frameId?: string;
    expectedRevision?: string; parked?: true } = {}) {
    this.requireContinuable();
    if (source.parked && (!source.step || !source.frameId || !source.timeline))
      throw new PlaytestArchiveError('not_ready', 'An immediate fork requires the exact parked frame');
    const supplied = name === undefined && source.parked ? undefined : playtestBranchLabel(name ?? '');
    return this.write(() => {
      const state = this.branchState();
      if (state.needsRepair || source.expectedRevision !== undefined && this.revision !== source.expectedRevision)
        throw new PlaytestArchiveError('not_ready', 'Branch selection or revision needs to be refreshed');
      const names = new Set(state.branches.map(b => b.label ?? b.id));
      let sequence = 1;
      while (names.has('分支 ' + sequence)) sequence++;
      const label = supplied ?? '分支 ' + sequence;
      if (names.has(label)) throw Error('Duplicate playtest branch name');
      const timeline = source.timeline ?? state.activeTimeline!;
      if (source.step !== undefined && !source.frameId && source.step !== state.branches.find(path => path.id === timeline)?.through)
        throw Object.assign(Error('A historical branch source requires a stable frame ID'), { code: 'CLI_BAD_ARGS' });
      const id = 'b_' + crypto.randomUUID().replaceAll('-', '').replace(/(.{8})$/, '_$1');
      const head = this.insertBranch(id, { ...source, timeline }, state.branches);
      if (!head.frameId) throw new PlaytestArchiveError('unsupported', 'A stable source frame ID is required. Upgrade a copy first.');
      this.db.exec(`CREATE TABLE IF NOT EXISTS branch_labels (path TEXT PRIMARY KEY REFERENCES paths(id) ON DELETE CASCADE,
        label TEXT NOT NULL UNIQUE, source TEXT NOT NULL, step INTEGER NOT NULL, frame_id TEXT NOT NULL, operation TEXT NOT NULL)`);
      this.db.exec('INSERT INTO branch_labels VALUES (?,?,?,?,?,?)', id, label, timeline, head.step, head.frameId,
        source.parked ? 'parked' : 'archive');
      // The selected frame owns the scoped storage snapshot. Validate the inherited projection before publishing.
      this.frameTarget(id, head.step, head.frameId);
      this.saveCheckout(id);
      return { ...this.branchState(), head, label };
    });
  }

  fork(id: string, parent: string, cut: number) {
    this.requireContinuable();
    if (!pathPattern.test(id) || id === 'original' || !Number.isSafeInteger(cut) || cut < 1)
      throw Error('Invalid playtest branch');
    this.write(() => {
      this.frames(parent, cut, cut);
      this.requireBranchSlot(id);
      this.db.exec("INSERT INTO paths VALUES (?,?,?,'recording',?)", id, parent, cut, cut);
      this.inheritRetention(id, parent);
    });
  }

  prepareFork(timeline: string, step: number | undefined, frameId?: string): PlaytestForkExpectation {
    this.requireContinuable();
    return transaction(this.db, () => {
      this.requireForkParent(timeline);
      const target = this.frameTarget(timeline, step, frameId);
      if (this.paths().length >= 128) throw Error('Branch exceeds capacity');
      const source = { timeline, step: target.step, ...(target.frameId && { frameId: target.frameId }) };
      const plan = { source, dataVersion: this.dataVersion() };
      return { ...plan, generation: this.generation(timeline, plan) };
    }, 'BEGIN');
  }

  forkAndAppendFirst(id: string, parent: string, cut: number, frame: PlaytestFrame, origin?: PlaytestBranchOrigin,
    frameId?: string, window = 0, expected?: PlaytestForkExpectation, fence?: PlaytestWriteFence) {
    const attempt = this.prepareFirstContinuation({ mode: 'fork', id, parent, cut, frame, origin, frameId, window, expected });
    const { window: retention } = attempt;
    return this.write(() => {
      const previous = this.readFirstContinuation(attempt);
      if (previous) return { through: previous.through };
      if (expected) this.assertWriteSource(expected, attempt.source);
      if (frameId !== undefined) this.resolvePosition({ timeline: parent, step: cut, frameId });
      this.enableRetention(retention);
      return this.writeFirstBranchFrame(parent, cut, attempt);
    }, fence);
  }

  private writeFirstBranchFrame(parent: string, cut: number,
    { id, first, json, origin, source, window, requestFingerprint }: PreparedFirstContinuation) {
    // Step zero belongs to the initial state, not a persisted checkpoint or input row.
    const previous = cut === 0 ? undefined : this.frames(parent, cut, cut)[0];
    if (cut === 0) this.frameTarget(parent, 0, source.frameId);
    const frame = JSON.parse(json) as PlaytestFrame;
    requireStoreTransition(frame, previous?.store ?? this.header.initial.store);
    if (this.header.contract.inputFrames) this.validateInputClock(frame, previous);
    assertPlaytestPointerFrame(this.header.contract, this.header.initial, frame, previous);
    this.requireBranchSlot(id);
    this.db.exec("INSERT INTO paths VALUES (?,?,?,'recording',?)", id, parent, cut, first);
    this.inheritRetention(id, parent);
    const firstFrameId = crypto.randomUUID();
    this.insertFrame(id, first, json, undefined, firstFrameId);
    // A plain positional fork has no capture provenance. Its retry checks the branch and stored frame.
    if (origin || source.frameId !== undefined || window)
      this.insertObservation(id, first, 'branch-origin', { ...origin, continuationId: id, firstFrameId, requestFingerprint });
    return { through: first };
  }

  frames(path: string, first: number, last: number, anchor?: Pick<PlaytestFramePosition, 'step' | 'frameId'>): PlaytestFrame[] {
    return this.readFrames(path, first, last, 'visible', anchor);
  }

  /** List the selected path's frame coordinates without loading frame payloads. */
  frameList(timeline: string, { from, to, fromFrameId, toFrameId, limit = 64 }: {
    from?: number; to?: number; fromFrameId?: string; toFrameId?: string; limit?: number;
  } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128) throw Error('Expected a frame list limit of 1–128');
    const chain = this.chain(timeline);
    const committedThrough = chain.at(-1)!.through;
    const first = fromFrameId === undefined ? from ?? this.startOf(chain)
      : this.resolvePosition({ timeline, step: from, frameId: fromFrameId }).step;
    const last = toFrameId === undefined ? to ?? committedThrough
      : this.resolvePosition({ timeline, step: to, frameId: toFrameId }).step;
    this.requireStep(chain, first);
    this.requireStep(chain, last);
    if (first > last) throw Error('Invalid playtest frame range');

    const end = Math.min(last, first + limit - 1);
    const items = this.frameCoordinates(chain, first, end);
    return { ok: true as const, timeline, committedThrough, fromStep: first, toStep: last, items, nextStep: end < last ? end + 1 : null };
  }

  /** Read identities in owner runs, including hidden execution frames during clip extraction. */
  private frameCoordinates(chain: PlaytestPath[], first: number, end: number) {
    const items: PlaytestFrameListItem[] = [];
    const add = (ownerPath: string, step: number, frameId?: string) => {
      const sourceOwnerPath = this.sourceOwnerPath(step);
      items.push({ ownerPath, step, ...(frameId === undefined ? {} : { frameId }), ...(sourceOwnerPath && { sourceOwnerPath }) });
    };
    if (first === 0) add('original', 0, this.idAt('original', 0));
    const query = this.hasFrameIds()
      ? `SELECT f.step, i.frame_id FROM frames f LEFT JOIN frame_ids i ON i.path=f.path AND i.step=f.step
        WHERE f.path=? AND f.step BETWEEN ? AND ? ORDER BY f.step LIMIT ?`
      : 'SELECT step FROM frames WHERE path=? AND step BETWEEN ? AND ? ORDER BY step LIMIT ?';
    for (const { ownerPath, from, to } of this.frameWindows(chain, first, end)) {
      const rows = this.db.all(query, ownerPath, from, to, to - from + 2);
      for (const { step, frame_id } of rows) {
        const expected = first + items.length;
        if (step !== expected) throw new InvalidPlaytestFrame(ownerPath, expected);
        add(ownerPath, step, this.storedFrameId(ownerPath, step, frame_id ?? undefined));
      }
      if (first + items.length !== to + 1) throw new InvalidPlaytestFrame(ownerPath, first + items.length);
    }
    return items;
  }

  /** Execution-only range read. The anchor, when supplied, is the public target, not a hidden checkpoint. */
  replayFrames(path: string, first: number, last: number, anchor?: Pick<PlaytestFramePosition, 'step' | 'frameId'>,
    expectedRevision?: string): PlaytestFrame[] {
    return this.readFrames(path, first, last, 'replay', anchor, expectedRevision);
  }

  /** Playback may only compare provable receipts. The source and its logical digest retain the original frames. */
  checkedReplayFrames(path: string, first: number, last: number, anchor?: Pick<PlaytestFramePosition, 'step' | 'frameId'>,
    expectedRevision?: string): PlaytestFrame[] {
    return this.readFrames(path, first, last, 'checked', anchor, expectedRevision);
  }

  private readFrames(path: string, first: number, last: number, range: 'visible' | 'replay' | 'checked',
    anchor?: Pick<PlaytestFramePosition, 'step' | 'frameId'>, expectedRevision?: string) {
    if (expectedRevision !== undefined) this.readOptions({ expectedRevision });
    if (anchor?.frameId !== undefined) this.resolvePosition({ timeline: path, step: anchor.step, frameId: anchor.frameId });
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first || last - first >= 128)
      throw Error('Invalid playtest frame range');
    const chain = this.chain(path);
    if (anchor && anchor.frameId === undefined && this.strictRolling) this.requireStep(chain, anchor.step);
    const start = range === 'visible' ? this.startOf(chain) : chain.at(-1)!.retainedFrom ?? clipReplayStart(this.header.clip);
    this.requireStep(chain, first, start);
    this.requireStep(chain, last, start);
    return this.framePage(chain, first, last, range === 'checked').map(({ frame }) => frame);
  }

  private frameAt(chain: PlaytestPath[], step: number) {
    this.requireStep(chain, step);
    if (!step) return { ownerPath: 'original', frame: { ...this.header.initial, step: 0 as const } };
    return this.framePage(chain, step, step)[0];
  }

  private hasFrameIds() {
    return this.openedWithFrameIds || !!this.db.one("SELECT 1 FROM sqlite_schema WHERE name='frame_ids' AND type='table'");
  }

  private idAt(ownerPath: string, step: number) {
    if (step === 0) return 'initial:' + this.header.recordingRun.runId;
    if (!this.hasFrameIds()) return undefined;
    const id = this.db.one('SELECT frame_id FROM frame_ids WHERE path=? AND step=?', ownerPath, step)?.frame_id;
    return this.storedFrameId(ownerPath, step, id);
  }

  private storedFrameId(ownerPath: string, step: number, id: unknown) {
    if (id === undefined && this.header.contract.version !== 2) return undefined;
    if (!isPlaytestFrameId(id) || id.startsWith('initial:'))
      throw new PlaytestArchiveError('invalid_archive', 'Invalid playtest frame identity at ' + ownerPath + ':' + step);
    return id;
  }

  private resolvePosition(value: Partial<PlaytestFramePosition>): PlaytestFramePosition {
    const at = readStorePosition(value);
    if (at.frameId === undefined) return { timeline: at.timeline, step: at.step! };
    const { timeline, frameId } = at;
    const chain = this.chain(timeline);
    const row = frameId === 'initial:' + this.header.recordingRun.runId ? { path: 'original', step: 0 }
      : this.hasFrameIds() ? this.db.one('SELECT path,step FROM frame_ids WHERE frame_id=?', frameId) : undefined;
    const step = row?.step;
    const owner = chain.findIndex(path => path.id === row?.path);
    if (typeof step !== 'number' || !Number.isSafeInteger(step) || owner < 0
      || step < this.startOf(chain) || step > this.prefixEnd(chain, owner) || step > 0 && step <= chain[owner].cut
      || at.step !== undefined && at.step !== step)
      throw new PlaytestArchiveError('frame_unavailable', 'Frame ID is unavailable on the selected timeline or step');
    return { timeline, step, frameId };
  }

  frameTarget(timeline: string, step: number | undefined, frameId?: string): PlaytestFrameTarget {
    const position = this.resolvePosition({ timeline, step, frameId });
    const { ownerPath, frame } = this.frameAt(this.chain(timeline), position.step);
    const id = this.idAt(ownerPath, position.step);
    const legacySource = id && this.version === PLAYTEST_EXPERIMENTAL_VERSION
      ? this.db.one('SELECT source_digest AS digest,path,step FROM replay_legacy_ids JOIN replay_format ON id=1 WHERE frame_id=?', id) as PlaytestFrameTarget['legacySource'] : undefined;
    return { ...position, ...(id === undefined ? {} : { frameId: id }), ...(legacySource && { legacySource: { ...legacySource } }), ownerPath, frame };
  }

  frameEvidence(timeline: string, step: number | undefined, frameId?: string): PlaytestFrameEvidence {
    const target = this.frameTarget(timeline, step, frameId);
    const { items, next } = this.observationsAt(timeline, target.step, null);
    const sourceOwnerPath = this.sourceOwnerPath(target.step);
    return { ...target, ...(sourceOwnerPath && { sourceOwnerPath }), observations: items, nextObservationId: next };
  }

  queryFrame(timeline: string, step: number | undefined, field: string, frameId?: string) {
    const at = this.resolvePosition({ timeline, step, frameId });
    return queryStore(position => this.storeAt(position), at, field);
  }

  frameStoreHistory(timeline: string, step?: number, frameId?: string) {
    const at = this.resolvePosition({ timeline, step, frameId });
    const chain = this.chain(timeline);
    this.requireStep(chain, at.step);
    const row = at.step ? this.historyPage(chain, at.step, at.step)[0] : undefined;
    const commits = row && this.historyCommits(row.ownerPath, row.frame, row.previous);
    return { ok: true as const, timeline, step: at.step, frameId: this.idAt(row?.ownerPath ?? 'original', at.step), available: commits !== undefined,
      status: commits !== undefined ? 'complete' as const : 'unavailable' as const,
      mode: this.header.contract.storeHistoryMode ?? 'inline' as const, commits: commits ?? [] };
  }

  // An isolated empty root can be copied, but cannot prove a zero-write step.
  // A dense receipt that disagrees with a known predecessor is corruption.
  private hasHistory(path: string, frame: PlaytestFrame, previous?: PlaytestObject, valid = validStoreTransition(frame, previous)) {
    if (!valid && this.header.contract.storeHistoryMode === 'dense') throw new InvalidPlaytestFrame(path, frame.step);
    return valid && (frame.storeCommits?.length !== 0 || previous !== undefined);
  }

  private historyCommits(path: string, frame: PlaytestFrame, previous?: PlaytestObject) {
    const commits = checkedStoreCommits(frame, previous);
    return this.hasHistory(path, frame, previous, commits !== undefined) ? commits : undefined;
  }

  private framePage(chain: PlaytestPath[], first: number, last: number, stripGaps = false) {
    if (!stripGaps && this.header.contract.storeHistoryMode !== 'dense') return this.ownedFrames(chain, first, last);
    return this.historyPage(chain, first, last).map(({ ownerPath, frame, previous }) => {
      if (!this.hasHistory(ownerPath, frame, previous) && stripGaps) delete frame.storeCommits;
      return { ownerPath, frame };
    });
  }

  /** One lookbehind per page, even across parent cuts. Never read below the selected root. */
  private historyPage(chain: PlaytestPath[], first: number, last: number) {
    const start = Math.max(first - 1, chain.at(-1)!.retainedFrom ?? clipReplayStart(this.header.clip), 1);
    const rows = this.ownedFrames(chain, start, last);
    return rows.slice(first - start).map(({ ownerPath, frame }, i) => ({
      ownerPath, frame, previous: frame.step === 1 ? this.header.initial.store : rows[first - start + i - 1]?.frame.store,
    }));
  }

  /**
   * Page recorded commits independently of the checkpoint restore window.
   * Follow next even on an empty page. Gaps mark frames lacking Store history.
   */
  storeCommitPage(timeline: string, options: PlaytestStoreCommitPageOptions = {}) {
    const { cursor, limit = 64 } = options;
    const direction = options.direction ?? cursor?.direction ?? 'forward';
    if (direction !== 'forward' && direction !== 'backward' || !Number.isSafeInteger(limit) || limit < 1 || limit > 128)
      throw Error('Expected forward or backward Store history pages with 1–128 commits');
    const revision = this.revision;
    const recordingRunId = this.header.recordingRun.runId;
    const stale = () => new PlaytestArchiveError('not_ready', 'Store history cursor changed. Read a fresh page.');
    if (!revision) throw new PlaytestArchiveError('unsupported', 'Store history pages require a versioned archive copy');
    if (options.expectedRevision !== undefined && revision !== options.expectedRevision
      || cursor !== undefined && (!cursor || cursor.revision !== revision || cursor.recordingRunId !== recordingRunId
        || cursor.timeline !== timeline || cursor.direction !== direction)) throw stale();
    const chain = this.chain(timeline);
    const from = options.from ?? cursor?.from ?? this.startOf(chain);
    const to = options.to ?? cursor?.to ?? chain.at(-1)!.through;
    if (cursor && (cursor.from !== from || cursor.to !== to || !Number.isSafeInteger(cursor.step)
      || cursor.step < Math.max(1, from) || cursor.step > to || !Number.isSafeInteger(cursor.index)
      || !isPlaytestFrameId(cursor.frameId) || cursor.checksum !== commitCursorChecksum(cursor))) throw stale();
    this.requireStep(chain, from);
    this.requireStep(chain, to);
    if (to < from) throw Error('Invalid Store history range');
    const identity = { revision, recordingRunId, timeline, direction, from, to };
    type Commit = NonNullable<ReturnType<typeof readPlaytestStoreCommits>>[number];
    const commits: (Commit & { step: number; frameId: string })[] = [];
    const gaps: number[] = [];
    const delta = direction === 'forward' ? 1 : -1;
    const start = cursor?.step ?? (delta > 0 ? Math.max(1, from) : to);
    const end = delta > 0 ? to : Math.max(1, from);
    const scan = Math.min(128, (end - start) * delta + 1);
    let bytes = 0;
    let last: CommitBoundary | null = null;
    const page = (boundary: CommitBoundary | null) => ({ ...identity, commits, gaps,
      next: boundary && { ...boundary, checksum: commitCursorChecksum(boundary) } });
    // Decode each range from its Store anchor once, keeping the same 128-frame scan bound for gaps.
    for (let offset = 0; offset < scan;) {
      // A small result limit should not turn a search through idle frames into single-frame reads.
      const size = Math.min(scan - offset, offset === 0 ? Math.min(32, limit) : 32);
      const first = start + delta * offset - (delta < 0 ? size - 1 : 0);
      const frames = this.historyPage(chain, first, first + size - 1);
      const positions = this.frameCoordinates(chain, first, first + size - 1);
      offset += size;
      for (let i = 0; i < size; i++) {
        const at = delta > 0 ? i : size - 1 - i;
        const { ownerPath, frame, previous } = frames[at];
        const { step, frameId } = positions[at];
        if (!frameId) throw new PlaytestArchiveError('unsupported', 'Store history pages require stable frame IDs');
        const history = this.historyCommits(ownerPath, frame, previous);
        const count = history?.length ?? 0;
        let index = delta > 0 ? 0 : count - 1;
        if (cursor?.step === step) {
          if (cursor.frameId !== frameId || (count ? cursor.index < 0 || cursor.index >= count : cursor.index !== -1)) throw stale();
          index = cursor.index + delta;
        } else if (!count) {
          if (!history) gaps.push(step);
          last = { ...identity, step, frameId, index: -1 };
        }
        while (history && index >= 0 && index < count) {
          const entry = { ...history[index], step, frameId };
          bytes += playtestBytes(JSON.stringify(entry));
          if (bytes > MAX_PLAYTEST_EXCERPT_BYTES) {
            if (!last) throw Error('Store commit exceeds the page budget');
            return page(last);
          }
          commits.push(entry);
          last = { ...identity, step, frameId, index };
          index += delta;
          if (commits.length === limit) {
            const done = step === end && (index < 0 || index >= count);
            return page(done ? null : last);
          }
        }
        if (step === end) return page(null);
      }
    }
    return page(last);
  }

  storeHistoryDump(timeline: string, from: number, to: number) {
    const chain = this.chain(timeline);
    this.requireStep(chain, from);
    this.requireStep(chain, to);
    if (to < from || to - from >= MAX_PLAYTEST_EXCERPT_POSITIONS) throw Error('Invalid Store history range');
    const start = Math.max(1, from);
    const anchor = start - 1;
    const initialState = this.header.initial.store;
    const frames: ArchiveHistoryFrame[] = [];
    let coveredFrom = start, bytes = 0, tickedTimeMs = 0;
    if (anchor === 0 || anchor >= this.startOf(chain)) {
      const base = anchor ? this.frameAt(chain, anchor).frame : undefined;
      tickedTimeMs = base ? playtestSimulationTimeMs(base) : 0;
      frames.push({ state: base?.store ?? initialState, reason: base ? 'checkpoint' : 'init', tickedTimeMs, timestamp: 0 });
      bytes = playtestBytes(playtestJSON(frames[0]));
    }
    for (const { ownerPath, frame, previous } of this.historyPage(chain, start, to)) {
      const history = this.historyCommits(ownerPath, frame, previous);
      tickedTimeMs = playtestSimulationTimeMs(frame);
      if (!history || !history.length && !frames.length) {
        frames.length = 1;
        frames[0] = { state: frame.store, reason: 'checkpoint', tickedTimeMs, timestamp: 0 };
        bytes = playtestBytes(playtestJSON(frames[0]));
        coveredFrom = frame.step + 1;
        continue;
      }
      for (const { reason, timestamp, store: state, operations } of history) {
        const entry = { reason, timestamp, tickedTimeMs, state, ...(frames.length && operations && { operations }) };
        bytes += playtestBytes(playtestJSON(entry));
        if (frames.length >= MAX_STORE_HISTORY_FRAMES || bytes > MAX_PLAYTEST_EXCERPT_BYTES) throw Error('Store history range exceeds its export budget');
        frames.push(entry);
      }
    }
    return { timeline, from, to, coveredFrom, dump: { frames, currentFrameIndex: frames.length - 1, initialState, tickedTimeMs } };
  }

  /** A bounded suffix of the selected path, carried with a native checkpoint. */
  checkpointStoreHistory(timeline: string, step: number, frameId?: string) {
    return this.checkpointStoreHistoryReceipt(timeline, step, frameId).history;
  }

  checkpointStoreHistoryReceipt(timeline: string, step: number, frameId?: string) {
    return this.historyReceipt(this.checkpointHistoryPages(timeline, step, frameId));
  }

  private historyReceipt(pages: Generator<void, PlaytestHistoryReceipt>) {
    let part = pages.next();
    while (!part.done) part = pages.next();
    return part.value;
  }

  /** The caller owns the connection and must exclude writes until this read completes. */
  async readCheckpointHistory(timeline: string, step: number, frameId: string | undefined, pause: () => Promise<void>) {
    const pages = this.checkpointHistoryPages(timeline, step, frameId);
    let part = pages.next();
    while (!part.done) {
      await pause();
      part = pages.next();
    }
    return part.value;
  }

  private *checkpointHistoryPages(timeline: string, step: number, frameId?: string,
    recovery?: { frame: PlaytestFrame; ownerPath: string }): Generator<void, PlaytestHistoryReceipt> {
    const at = this.resolvePosition({ timeline, step, frameId });
    const chain = this.chain(timeline);
    const { frame: target, ownerPath } = recovery ?? this.frameAt(chain, at.step);
    const tickedTimeMs = playtestSimulationTimeMs(target);
    const duration = this.header.storeHistoryDurationMs;
    const oldest = Math.max(1, this.strictRolling ? chain[0].retainedFrom ?? 0 : this.startOf(chain));
    const { variableDelta, tickRate, historyRequirement: requirement } = this.header.contract;
    const retained = retainedCommits(requirement);
    // A zero cutoff can still discard older commits from input-only frames at time zero.
    const cutoff = duration === undefined || duration > tickedTimeMs || !retained && duration === tickedTimeMs
      ? -Infinity : variableDelta
      ? tickedTimeMs - duration : fixedHistoryCutoffStep(playtestSimulationStep(target), duration, tickRate);
    const initialState = this.header.initial.store;
    const limits = new Set<HistoryLimit>();
    const gaps: number[] = [];
    let syntheticStep: number | undefined;
    const entries: { json: string; bytes: number; step: number; index: number; hasOperations: boolean }[] = [];
    const budget = MAX_CHECKPOINT_HISTORY_BYTES - playtestBytes(JSON.stringify(initialState));
    let bytes = 0;
    const push = (frame: ArchiveHistoryFrame, step: number, index = 0) => {
      if (entries.length >= MAX_STORE_HISTORY_FRAMES) {
        limits.add('entry_limit');
        return false;
      }
      const json = JSON.stringify(frame);
      const size = playtestBytes(json) + 1;
      entries.push({ json, bytes: size, step, index, hasOperations: frame.operations !== undefined });
      bytes += size;
      // A crossing entry may still fit as a baseline once its operations are stripped.
      if (bytes > budget) limits.add('byte_limit');
      return bytes <= budget;
    };

    // Count actual commits, not input frames. An arbitrarily long run of empty
    // frames can separate two commits at the same simulation time.
    scan: {
      let findBaseline = this.storeDeltas;
      for (let high = at.step; high >= oldest;) {
        yield;
        const low = Math.max(oldest, high - 31);
        const page = this.historyPage(chain, low, high);
        for (let i = page.length - 1; i >= 0; i--) {
          const { ownerPath, frame, previous } = page[i];
          const commits = this.historyCommits(ownerPath, frame, previous);
          // A hidden predecessor can validate a receipt, never supply a visible checkpoint baseline.
          if (!commits || !commits.length && frame.step === oldest && oldest > 1) {
            if (!commits) gaps.push(frame.step);
            // A retained idle root still provides the settled snapshot for diagnostic restoration.
            limits.add(!commits && (previous || frame.storeCommits === undefined) ? 'gap' : 'retention');
            syntheticStep = frame.step;
            push({ state: frame.store, reason: 'checkpoint', tickedTimeMs: playtestSimulationTimeMs(frame), timestamp: 0 }, frame.step);
            break scan;
          }
          for (let index = commits.length - 1; index >= 0; index--) {
            const { reason, timestamp, tickedTimeMs, store: state, operations } = commits[index];
            if (!push({ reason, timestamp, tickedTimeMs, state, ...(operations && { operations }) }, frame.step, index)
              || this.simulationPosition(frame) <= cutoff && entries.length > retained) break scan;
          }
        }
        high = low - 1;
        // Past the window only the last write or gap can supply the baseline.
        if (findBaseline && high > oldest && this.simulationPosition(page[0].frame) <= cutoff) {
          findBaseline = false;
          high = this.idleHistoryAnchor(chain, oldest, high, page[0].frame);
        }
      }
      if (oldest === 1) push({ state: initialState, reason: 'init', tickedTimeMs: 0, timestamp: 0 }, 0);
      else limits.add('retention');
    }
    yield;
    entries.reverse();

    // The baseline has no preceding entry to apply its operations to. Account
    // for the exact UTF-8 size including coverage, IDs and the initial snapshot.
    const prefix = '{"frames":[';
    const strict = requirement && requirement !== 'diagnostic';
    const toFrameId = this.idAt(ownerPath, at.step);
    let size = 0, suffix = '';
    while (entries.length) {
      const base = entries[0];
      if (base.hasOperations) {
        const { operations: _prior, ...state } = JSON.parse(base.json) as ArchiveHistoryFrame;
        bytes -= base.bytes;
        base.json = JSON.stringify(state);
        base.bytes = playtestBytes(base.json) + 1;
        bytes += base.bytes;
      }
      const coverage = strict ? {
        fromStep: base.step, fromIndex: base.index, toStep: at.step, toIndex: entries.at(-1)!.index,
        gaps, entries: entries.length, ...(base.step === syntheticStep && { synthetic: true }),
        // A clip starting at step 1 keeps its initial state outside the visible range.
        fromFrameId: this.frameCoordinates(chain, base.step, base.step)[0].frameId,
        toFrameId,
      } : toFrameId ? { toFrameId } : undefined;
      const tail = JSON.stringify({ currentFrameIndex: entries.length - 1, initialState, tickedTimeMs, coverage });
      suffix = '],' + tail.slice(1);
      size = playtestBytes(prefix + suffix) + bytes - 1;
      if (size <= MAX_CHECKPOINT_HISTORY_BYTES) break;
      limits.add('byte_limit');
      bytes -= entries.shift()!.bytes;
    }
    const fits = entries.length > 0;
    return { ...(fits && { history: prefix + entries.map(entry => entry.json).join(',') + suffix }), coverage: {
      mode: this.header.contract.storeHistoryMode ?? 'inline',
      status: !fits || limits.has('gap') && gaps.at(-1) === at.step ? 'unavailable' : limits.size ? 'partial' : 'complete',
      reasons: [...limits], gaps, fromStep: entries[0]?.step ?? at.step, toStep: at.step,
      entries: entries.length, bytes: fits ? size : 0,
    } };
  }

  private idleHistoryAnchor(chain: PlaytestPath[], oldest: number, high: number, idle: PlaytestFrame) {
    const state = JSON.stringify(this.encodedState(idle));
    for (const { ownerPath, from, to } of [...this.frameWindows(chain, oldest, high)].reverse()) {
      // Only skip empty receipts with an empty delta or the same full snapshot.
      const row = this.db.one(`SELECT step FROM frames WHERE path=? AND step BETWEEN ? AND ?
        AND (json_extract(json, '$.storeCommits') IS NOT '[]' OR NOT (
          (store_kind='delta' AND store_json='[]') OR (store_kind='full' AND store_json=?)))
        ORDER BY step DESC LIMIT 1`, ownerPath, from, to, state);
      const anchor = row ? Number(row.step) : from - 1;
      if (anchor < to && this.db.one('SELECT count(*) AS n FROM frames WHERE path=? AND step BETWEEN ? AND ?',
        ownerPath, anchor + 1, to)?.n !== to - anchor) throw Error('Playtest range has a gap');
      if (row || from === oldest) {
        // The first matching full snapshot may itself be a legacy false-empty
        // write. If the preceding state differs, let the page reader locate it.
        const step = Math.max(oldest, anchor);
        if (step === high || playtestJSON(this.ownedFrames(chain, step, step)[0].frame.store) !== playtestJSON(idle.store)) return high;
        return step;
      }
    }
    return high;
  }

  private planPosition(selector: PlaytestFrameSelector, named: boolean) {
    if (!named) return this.resolvePosition(selector);
    const { timeline, step, frameId } = this.frameTarget(selector.timeline, selector.step, selector.frameId);
    if (!frameId) throw new PlaytestArchiveError('unsupported', 'Named reads require a stable frame ID. Upgrade a copy first.');
    return { timeline, step, frameId };
  }

  private readOptions(options: StorePlanOptions) {
    if (options.compatibility !== undefined && options.compatibility !== '1game')
      throw Error('Unknown Store plan compatibility');
    const revision = this.revision;
    if (options.expectedRevision !== undefined && (!revision || revision !== options.expectedRevision))
      throw new PlaytestArchiveError('not_ready', 'Archive revision changed. Read a fresh plan.');
    return revision;
  }

  private requireForward(from: PlaytestFramePosition, to: PlaytestFramePosition) {
    if (from.timeline !== to.timeline || to.timeline !== this.resolveTimeline() || from.step > to.step)
      throw Object.assign(Error('Expected a forward diff on the active branch'), { code: 'CLI_BAD_ARGS' });
  }

  diffFrames(from: PlaytestFrameSelector, to: PlaytestFrameSelector, field: string, options: StorePlanOptions = {}) {
    const strict = options.compatibility === '1game';
    const revision = this.readOptions(options);
    const left = this.planPosition(from, strict), right = this.planPosition(to, strict);
    if (strict) this.requireForward(left, right);
    return { ...diffStore(at => this.storeAt(at), left, right, field),
      ...(strict && { revision, recordingRunId: this.header.recordingRun.runId }) };
  }

  /** The CLI pins a SQLite read transaction. The Worker does the same for the entire batch. */
  storePlan(tasks: unknown, defaultTimeline: () => string = () => this.resolveTimeline(), options: StorePlanOptions = {}) {
    if (!Array.isArray(tasks) || tasks.length < 1 || tasks.length > MAX_PLAYTEST_STORE_TASKS)
      throw Error(`Expected a Store plan with 1–${MAX_PLAYTEST_STORE_TASKS} tasks`);
    const revision = this.readOptions(options);
    const strict = options.compatibility === '1game';
    const ids = storeTaskIds(tasks, strict);
    let active: string | undefined;
    const fallback = () => active ??= defaultTimeline();
    const resolve = (at: PlaytestFrameSelector) => this.planPosition(at, !!ids);
    const stores = new Map<string, PlaytestValue>();
    const read = (at: PlaytestFramePosition) => {
      const key = `${at.timeline}:${at.step}`;
      const cached = stores.get(key);
      if (cached !== undefined) return cached;
      const store = this.storeAt(at);
      stores.set(key, store);
      return store;
    };
    const invalid = (code: 'invalid_task' | 'read_failed' | 'frame_unavailable', error: unknown) => ({ ok: false as const, error: {
      code, message: error instanceof Error ? error.message : String(error),
    } });
    let historyBytes = 0;
    const rows = Array.from(tasks, input => {
      let task: PlaytestStoreTask<PlaytestFrameSelector>;
      try { task = parseStoreTask(input, fallback); }
      catch (error) { return invalid('invalid_task', error); }
      const { op } = task;
      try {
        if (op === 'history' || op === 'evidence' || op === 'events') {
          const at = ids ? resolve(task.at) : task.at;
          if (op === 'history') {
            const history = this.frameStoreHistory(at.timeline, at.step, at.frameId);
            if (ids && !history.available)
              return { op, ...history, ...invalid('read_failed', Error('No Store history was recorded for this frame')) };
            if (this.header.contract.storeHistoryMode === 'dense') {
              // Charge whole commit arrays in order, with a separator between successful tasks.
              const size = playtestBytes(JSON.stringify(history.commits)) + (historyBytes ? 1 : 0);
              if (historyBytes + size > MAX_PLAYTEST_EXCERPT_BYTES)
                throw Error('Store history exceeds the plan budget. Use storeCommitPage for larger results.');
              historyBytes += size;
            }
            return { op, ...history };
          }
          if (op === 'evidence') return { ok: true as const, op, ...this.frameEvidence(at.timeline, at.step, at.frameId) };
          const { timeline, step, frameId, ownerPath, frame } = this.frameTarget(at.timeline, at.step, at.frameId);
          const { input, held, effects } = 'clock' in frame ? frame : { input: [], held: [], effects: [] };
          return { ok: true as const, op, timeline, step, frameId, ownerPath, input, held, effects,
            ...('clock' in frame && frame.inputEvidence && { inputEvidence: frame.inputEvidence }) };
        }
        const { field = '' } = task;
        if (op === 'query') return { op, ...queryStore(read, resolve(task.at), field) };
        const from = resolve(task.from), to = resolve(task.to);
        if (strict) {
          try { this.requireForward(from, to); }
          catch (error) { return invalid('invalid_task', error); }
        }
        return { op, ...diffStore(read, from, to, field) };
      } catch (error) { return invalid(error instanceof PlaytestArchiveError && error.code === 'frame_unavailable'
        ? error.code : 'read_failed', error); }
    });
    const results = rows.map((row, i) => ({ ...row, ...(ids && { taskId: ids[i] }) }));
    return { ...summarizeStoreResults(results, !!ids),
      ...((ids || options.expectedRevision !== undefined) && { revision, recordingRunId: this.header.recordingRun.runId }) };
  }

  private storeAt({ timeline, step }: PlaytestFramePosition) {
    return this.frameAt(this.chain(timeline), step).frame.store;
  }

  private prefixEnd(chain: PlaytestPath[], index: number) {
    return Math.min(chain[index].through, ...chain.slice(index + 1).map(path => path.cut));
  }

  private startOf(chain: PlaytestPath[]) {
    if (this.strictRolling) return chain[0].visibleStart ?? this.windowStart([chain[0]], this.header.retentionSteps!);
    return this.header.clip?.first ?? Math.max(this.header.derivedFrom?.first ?? 0, chain.at(-1)!.retainedFrom ?? 0);
  }

  private requireStep(chain: PlaytestPath[], step: number, start = this.startOf(chain)) {
    if (this.hasRollingRetention && Number.isSafeInteger(step) && step >= 0 && step < start)
      throw new PlaytestArchiveError('frame_unavailable', 'Playtest frame precedes the retained range starting at step ' + start);
    if (!Number.isSafeInteger(step) || step < start || step > chain.at(-1)!.through)
      throw Error('Playtest range exceeds the committed prefix');
  }

  private *frameWindows(chain: PlaytestPath[], first: number, last: number) {
    for (const [index, current] of chain.entries()) {
      const from = Math.max(first, current.cut + 1);
      const to = Math.min(last, this.prefixEnd(chain, index));
      if (from <= to) yield { ownerPath: current.id, from, to };
    }
  }

  private ownedFrames(chain: PlaytestPath[], first: number, last: number) {
    const result: { frame: PlaytestFrame; ownerPath: string }[] = [];
    for (const { ownerPath, from, to } of this.frameWindows(chain, first, last)) {
      for (const frame of this.readOwnFrames(ownerPath, from, to)) {
        if (frame.step !== first + result.length) throw Error('Invalid playtest frame');
        if (frame.step === from) this.validateInputClock(frame, result.at(-1)?.frame);
        result.push({ frame, ownerPath });
      }
    }
    if (result.length !== last - first + 1) throw Error('Playtest range has a gap');
    return result;
  }

  private storeAnchor(path: string, step: number): number {
    const anchor = this.db.one("SELECT max(step) AS step FROM frames WHERE path=? AND step<=? AND store_kind='full'", path, step)?.step;
    if (typeof anchor !== 'number' || !Number.isSafeInteger(anchor) || step - anchor > MAX_PLAYTEST_STORE_DELTA_CHAIN)
      throw new InvalidPlaytestFrame(path, step);
    return anchor;
  }

  private validateInputClock(frame: PlaytestFrame, previous?: Pick<PlaytestFrame, 'step' | 'simulationStep' | 'inputTimeMs' | 'simulationTimeMs'>) {
    if ((previous || frame.step === 1) && !followsPlaytestFrame(frame,
      previous ? playtestSimulationStep(previous) : 0, previous?.inputTimeMs ?? 0, previous ? playtestSimulationTimeMs(previous) : 0))
      throw Error('Playtest input and simulation clocks do not follow the previous frame');
  }

  private validArchivedFrame(frame: unknown, step: number): frame is PlaytestFrame {
    return validPlaytestFrame(frame, this.header.contract, step)
      && (this.header.contract.storeHistoryMode !== 'dense' || frame.storeCommits !== undefined);
  }

  private readOwnFrames(path: string, first: number, last: number): PlaytestFrame[] {
    if (!this.storeDeltas) {
      const rows = this.db.all(`SELECT step, CASE WHEN typeof(json)='text' AND length(CAST(json AS BLOB))<=? THEN json END AS json
        FROM frames WHERE path=? AND step BETWEEN ? AND ? ORDER BY step LIMIT ?`, playtestFrameBudget(this.header.contract), path, first, last, last - first + 2);
      const result: PlaytestFrame[] = [];
      for (const [index, row] of rows.entries()) {
        const step = first + index;
        if (row.step !== step) throw new InvalidPlaytestFrame(path, typeof row.step === 'number' ? Math.min(row.step, step) : step);
        try {
          if (typeof row.json !== 'string') throw Error();
          const frame: unknown = JSON.parse(row.json);
          if (!this.validArchivedFrame(frame, step)) throw Error();
          this.validateInputClock(frame, result.at(-1));
          // A legacy or unusable checkpoint does not prevent reading and replaying this frame.
          if (playtestBytes(playtestJSON(frame)) > playtestFrameBudget(this.header.contract)) throw Error();
          result.push(frame);
        } catch { throw new InvalidPlaytestFrame(path, step); }
      }
      if (result.length !== last - first + 1) throw new InvalidPlaytestFrame(path, first + result.length);
      return result;
    }

    const rows = this.db.all(`SELECT step, store_kind,
      CASE WHEN length(CAST(json AS BLOB))<=? THEN json END AS json,
      CASE WHEN length(CAST(json AS BLOB))+length(CAST(store_json AS BLOB))<=? THEN store_json END AS store_json
      FROM frames WHERE path=? AND step BETWEEN (
        SELECT max(step) FROM frames WHERE path=? AND step BETWEEN ? AND ? AND store_kind='full'
      ) AND ? ORDER BY step LIMIT ?`, playtestFrameBudget(this.header.contract), playtestFrameBudget(this.header.contract) + 2, path, path,
    first - MAX_PLAYTEST_STORE_DELTA_CHAIN, first, last, last - first + MAX_PLAYTEST_STORE_DELTA_CHAIN + 2);
    const anchor = rows[0]?.step;
    if (typeof anchor !== 'number') throw new InvalidPlaytestFrame(path, first);
    const result: PlaytestFrame[] = [];
    let previousJSON: string | undefined;
    let previousFrame: PlaytestFrame | undefined;
    let lastFull = anchor;
    for (const [index, row] of rows.entries()) {
      const step = anchor + index;
      try {
        if (row.step !== step || typeof row.json !== 'string' || typeof row.store_json !== 'string') throw Error();
        if (row.store_kind === 'full') lastFull = step;
        else if (step - lastFull > MAX_PLAYTEST_STORE_DELTA_CHAIN) throw Error();
        const receipt: unknown = JSON.parse(row.json);
        if (typeof receipt !== 'object' || !receipt || Array.isArray(receipt) || Object.hasOwn(receipt, 'store')) throw Error();
        const combined = this.header.frameStateEncoding === 'store-and-storage-v1';
        const state = decodePlaytestStore(row.store_kind, row.store_json, previousJSON, combined ? 0 : 1);
        if (combined && (Object.hasOwn(receipt, 'storage') || Object.keys(state).length !== 2
          || !Object.hasOwn(state, 'store') || !Object.hasOwn(state, 'storage'))) throw Error();
        const frame = combined ? { ...receipt, store: state.store, storage: state.storage } : { ...receipt, store: state };
        // A missing or unusable checkpoint can still be replayed from the start.
        if (!this.validArchivedFrame(frame, step)) throw Error();
        this.validateInputClock(frame, previousFrame);
        previousFrame = frame;
        validateParsedPlaytestData(receipt);
        if (playtestBytes(JSON.stringify(frame)) > playtestFrameBudget(this.header.contract)) throw Error();
        previousJSON = JSON.stringify(state);
        if (step >= first) result.push(frame);
      } catch {
        throw new InvalidPlaytestFrame(path, step);
      }
    }
    if (result.length !== last - first + 1) throw new InvalidPlaytestFrame(path, anchor + rows.length);
    return result;
  }

  private readFeedback(row: Record<string, unknown>, frameId?: string): PlaytestFeedback {
    if (typeof row.path !== 'string' || typeof row.id !== 'number' || !Number.isSafeInteger(row.id)
      || row.id < 1 || typeof row.step !== 'number' || !Number.isSafeInteger(row.step)
      || row.step < 0 || typeof row.json !== 'string') throw Error('归档中的反馈身份无效');
    const data = JSON.parse(row.json);
    if (typeof data?.text !== 'string' || !data.text.trim()) throw Error('归档中的反馈文本无效');
    if (data.frameId !== undefined && data.frameId !== frameId)
      throw new PlaytestArchiveError('frame_unavailable', 'Feedback frame ID is no longer available');
    const { feedbackId } = data;
    if (feedbackId !== undefined && !isPlaytestFeedbackId(feedbackId))
      throw new PlaytestArchiveError('invalid_archive', 'Invalid playtest feedback ID');
    return { ownerPath: row.path, id: row.id, step: row.step, text: data.text,
      ...(frameId === undefined ? {} : { frameId }), ...(feedbackId === undefined ? {} : { feedbackId }) };
  }

  feedbackAt(path: string, step: number, beforeId: number | null, frameId?: string) {
    if (frameId !== undefined) this.resolvePosition({ timeline: path, step, frameId });
    const chain = this.chain(path);
    const rows = this.observationRows(chain, step, beforeId, 'feedback');
    const id = rows.length ? this.idAt(this.frameAt(chain, step).ownerPath, step) : undefined;
    const items = rows.slice(0, 64).map(row => this.readFeedback(row, id));
    return { items, next: rows.length > items.length ? items.at(-1)!.id : null };
  }

  feedbackById(timeline: string, feedbackId: string, selection: Partial<Pick<PlaytestFramePosition, 'step' | 'frameId'>> = {}) {
    const row = this.feedbackRow(feedbackId);
    const chain = this.chain(timeline);
    const owner = chain.findIndex(path => path.id === row?.path);
    if (!row || owner < 0 || typeof row.step !== 'number'
      || row.step < this.startOf(chain) || row.step > this.prefixEnd(chain, owner))
      throw new PlaytestArchiveError('feedback_unavailable', 'Feedback ID is unavailable on the selected timeline');
    if (selection.step !== undefined && selection.step !== row.step)
      throw new PlaytestArchiveError('frame_unavailable', 'Feedback ID does not match the selected step');
    if (selection.frameId !== undefined) this.resolvePosition({ timeline, step: row.step, frameId: selection.frameId });
    return this.readFeedback(row, this.idAt(this.frameAt(chain, row.step).ownerPath, row.step));
  }

  private feedbackRow(feedbackId: string) {
    if (!isPlaytestFeedbackId(feedbackId)) throw Error('Invalid playtest feedback ID');
    const rows = this.db.all(
      "SELECT id,path,step,json FROM observations WHERE kind='feedback' AND json_extract(json,'$.feedbackId')=? LIMIT 2", feedbackId);
    if (rows.length > 1) throw new PlaytestArchiveError('invalid_archive', 'Duplicate playtest feedback ID');
    return rows[0];
  }

  observationsAt(path: string, step: number, beforeId: number | null, frameId?: string) {
    const position = this.resolvePosition({ timeline: path, step, frameId });
    return this.observationPage(this.chain(path), position.step, beforeId);
  }

  private observationPage(chain: PlaytestPath[], step: number, beforeId: number | null) {
    const rows = this.observationRows(chain, step, beforeId, null);
    const items = rows.slice(0, 64).map(row => this.readObservation(row));
    return { items, next: rows.length > items.length ? items.at(-1)!.id : null };
  }

  private observationRows(chain: PlaytestPath[], step: number, beforeId: number | null, kind: string | null) {
    this.requireStep(chain, step);
    if (beforeId !== null && (!Number.isSafeInteger(beforeId) || beforeId < 1)) throw Error('Invalid playtest observation cursor');
    const paths = chain.filter((_, index) => step <= this.prefixEnd(chain, index)).map(item => item.id);
    return this.db.all(
      `SELECT id,path,step,kind,json FROM observations WHERE step=? AND (? IS NULL OR id<?)
        AND (? IS NULL OR kind=?) AND length(CAST(json AS BLOB))<=?
        AND path IN (${paths.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 65`,
      step, beforeId, beforeId, kind, kind, maxObservationBytes, ...paths);
  }

  async excerpt(selection: PlaytestExcerptSelection, yieldPage: () => Promise<void> = async () => {}) {
    const { path, feedback } = selection;
    if (!feedback || !Number.isSafeInteger(feedback.id) || feedback.id < 1)
      throw Error('回放的反馈或区间无效');
    const chain = this.chain(path);
    const selected = chain.at(-1)!;
    const owner = chain.findIndex(item => item.id === feedback.ownerPath);
    if (owner < 0) throw Error('此时间线没有可导出的反馈');
    const rows = this.db.all(
      "SELECT id,path,step,json FROM observations WHERE kind='feedback' AND path=? AND id=? AND length(CAST(json AS BLOB))<=? LIMIT 2",
      feedback.ownerPath, feedback.id, maxObservationBytes);
    if (rows.length !== 1) throw new PlaytestArchiveError('frame_unavailable', '所选反馈已失效或身份不唯一');
    const step = Number(rows[0].step);
    if (feedback.frameId !== undefined) this.resolvePosition({ timeline: path, step, frameId: feedback.frameId });
    this.requireStep(chain, step);
    if (step > this.prefixEnd(chain, owner)) throw Error('所选反馈位于分叉点之后');
    const note = this.readFeedback(rows[0], this.idAt(this.frameAt(chain, step).ownerPath, step));
    if (feedback.feedbackId !== undefined && note.feedbackId !== feedback.feedbackId)
      throw new PlaytestArchiveError('feedback_unavailable', 'The selected feedback ID has changed');
    let range;
    if ('useClipRange' in selection) {
      const clip = this.header.clip;
      if (!clip?.feedbackTarget || clip.feedbackTarget.feedbackId !== note.feedbackId)
        throw Error('所选反馈与导入片段不符');
      range = clip;
    } else {
      range = this.feedbackRange(path, note.step, selection.before, selection.after);
    }
    const { first, last } = range;
    return this.collectExcerpt(chain, { ...this.describeExcerpt(selected, first, last, note.step), feedback: note }, yieldPage);
  }

  async rangeExcerpt(path: string, first: number, last: number) {
    const chain = this.chain(path);
    this.requireStep(chain, first);
    this.requireStep(chain, last);
    if (first > last) throw Error('Invalid playtest excerpt range');
    return this.collectExcerpt(chain, this.describeExcerpt(chain.at(-1)!, first, last, first), () => {});
  }

  private sourceOwnerPath(step: number) {
    return this.header.clip?.owners.find(owner => step >= owner.first && step <= owner.last)?.path;
  }

  private checkpointAt(path: string, step: number) {
    const frame = this.frames(path, step, step)[0];
    if (this.header.contract.checkpointVersion !== 1 || !validPlaytestCheckpoint(frame, this.header.contract))
      throw new PlaytestArchiveError('checkpoint_unavailable', 'No usable playtest checkpoint at step ' + step);
    return frame;
  }

  clipCheckpoint(path = 'original') {
    if (this.strictRolling) return undefined;
    const first = this.replayStartFor(path);
    return first ? this.checkpointAt(path, first) : undefined;
  }

  observationHead() {
    return Number(this.db.one('SELECT max(id) AS head FROM observations')?.head ?? 0);
  }

  /** Build into a private, empty database. Its caller publishes only the validated result. */
  async deriveClip(db: PlaytestDatabase,
    { check = () => {}, yieldPage = () => {} }: { check?: () => void; yieldPage?: () => void | Promise<void> } = {}) {
    const { clip } = this.header;
    if (!clip) throw new PlaytestArchiveError('invalid_archive', 'Only a read-only clip can be derived');
    if (clipReplayStart(clip) > 1 && !declaresCheckpointRetention(this.header.contract))
      throw new PlaytestArchiveError('prefix_unavailable', 'Continuing this clip requires full inputs or an independently restorable root');
    check();
    // Keep the source stable through asynchronous asset reads. No source metadata or checkout is modified.
    this.db.exec('BEGIN');
    try {
      await this.validateRecording({ check, yieldPage });
      const timelineDigest = await this.timelineDigest('original', clip.last, check);
      // Rebuild the private file with the same execution root. For a checkpoint-only
      // clip the original cut is first - 1, which becomes a retained root on promotion.
      await this.extractClip(db, 'original', clip.first, clip.last, { replayPrefix: clip.replayPrefix, check, yieldPage });
      const staged = PlaytestArchive.open(db);
      await staged.validatePortable({ check, yieldPage, assetsAlreadyVerified: true });
      const { clip: _clip, ...source } = staged.header;
      const derived = { ...source, recordingRun: { ...source.recordingRun, runId: crypto.randomUUID() },
        derivedFrom: { ...clip, recordingRunId: source.recordingRun.runId, timelineDigest } };
      verifyPlaytestHeader(derived);
      transaction(db, () => {
        db.exec('UPDATE header SET json=? WHERE id=1', JSON.stringify(derived));
        writeArchiveUpdatedAt(db);
      });
      const opened = PlaytestArchive.open(db);
      await opened.validateRecording({ check, yieldPage });
      if (clip.feedbackTarget) opened.feedbackById('original', clip.feedbackTarget.feedbackId, clip.feedbackTarget);
      check();
      this.db.exec('COMMIT');
      return opened;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* The source transaction may have already closed. */ }
      throw error;
    }
  }

  /** The preview and the file use identical coordinates, irrespective of physical branch owners. */
  async previewFeedbackDelivery(selection: PlaytestFeedbackClipSelection) {
    const { timeline, first, last, feedbackScope, feedbackId } = selection;
    const target = this.feedbackById(timeline, feedbackId, selection);
    if (feedbackScope !== 'single' && feedbackScope !== 'window') throw Error('Invalid feedback export scope');
    if (first > target.step || last < target.step || !target.frameId || target.step < 1)
      throw Error('Feedback is outside the selected clip');
    const chain = this.chain(timeline);
    this.requireStep(chain, first);
    this.requireStep(chain, last);
    const notes: Omit<PlaytestFeedback, 'ownerPath'>[] = [];
    let characters = 0;
    const add = ({ ownerPath: _owner, ...item }: PlaytestFeedback) => {
      characters += item.text.length;
      if (characters > 1_000_000 || notes.length >= 4096) throw Error('反馈列表过大，请缩短范围或仅分享所选反馈');
      notes.push(item);
    };
    if (feedbackScope === 'single') add(target);
    else {
      if (last - first + 1 > MAX_PLAYTEST_EXCERPT_POSITIONS) throw Error('请缩短反馈预览范围');
      for (let step = first; step <= last; step++) {
        let before: number | null = null;
        do {
          const page = this.feedbackAt(timeline, step, before);
          page.items.forEach(add);
          before = page.next;
        } while (before !== null);
      }
    }
    const json = JSON.stringify([this.header.recordingRun.runId, this.header.clip?.timeline ?? timeline, first, last,
      feedbackScope, feedbackId, selection.replayPrefix, notes]);
    return { notes, digest: await playtestDigest(new TextEncoder().encode(json)) };
  }

  /** Copy a committed window into a private, empty database before publication. */
  async extractClip(db: PlaytestDatabase, path: string, first: number, last: number,
    { replayPrefix = false, feedbackTarget, feedbackScope, expectedFeedbackDigest, lastObservationId, assetReader, referenceAssets = false,
      check = () => {}, yieldPage = () => {} }:
    { replayPrefix?: boolean; feedbackTarget?: PlaytestClipFeedbackTarget | null;
      referenceAssets?: boolean;
      lastObservationId?: number; assetReader?: (path: string) => Promise<PlaytestAsset>;
      check?: () => void; yieldPage?: () => void | Promise<void> } & PlaytestFeedbackDelivery = {}) {
    check();
    const chain = this.chain(path);
    this.requireStep(chain, first);
    this.requireStep(chain, last);
    if (last < Math.max(first, 1)) throw Error('An executable playtest clip requires a recorded frame');
    if (replayPrefix && this.replayStartFor(path) > 1)
      throw new PlaytestArchiveError('prefix_unavailable', this.hasRollingRetention
        ? 'Earlier playtest input was pruned by rolling retention' : 'Playtest input has no replay prefix; extract from its source archive');
    const { contract, initial, storeHistoryDurationMs } = this.header;
    const checkpoint = first > 0 && !replayPrefix ? this.checkpointAt(path, first) : undefined;
    if (checkpoint && contract.version === 2 && (!contract.checkpointTakeover
      || contract.pointers && first > 1 && !playtestPointerRoot(checkpoint)))
      throw new PlaytestArchiveError('checkpoint_unavailable', 'Playtest clip requires the replay prefix at step ' + first);
    const source = this.header.clip;
    const inherited = source?.feedbackTarget;
    const target = feedbackTarget === undefined
      ? inherited && inherited.step >= first && inherited.step <= last ? inherited : undefined
      : feedbackTarget;
    if (target) this.feedbackById(path, target.feedbackId, target);
    if (feedbackScope !== undefined && !target || expectedFeedbackDigest !== undefined && !feedbackScope)
      throw Error('A scoped feedback export needs a feedback target and scope');
    const selection = target && feedbackScope !== undefined
      ? { ...target, timeline: path, first, last, feedbackScope, replayPrefix } : undefined;
    const preview = selection && await this.previewFeedbackDelivery(selection);
    if (expectedFeedbackDigest !== undefined && expectedFeedbackDigest !== preview?.digest)
      throw new PlaytestArchiveError('feedback_conflict', '反馈已改变，请重新预览');
    const ownership = source?.owners ?? chain.map((owner, index) => ({
      path: owner.id, first: index === 0 ? 0 : owner.cut + 1, last: this.prefixEnd(chain, index),
    }));
    const owners = ownership.map(owner => ({ path: owner.path, first: Math.max(first, owner.first), last: Math.min(last, owner.last) }))
      .filter(owner => owner.first <= owner.last);
    const clip: PlaytestClipSource = { timeline: source?.timeline ?? path, first, last, owners,
      ...(replayPrefix && first > 0 && { replayPrefix: true }), ...(target && { feedbackTarget: target }) };
    const { retentionSteps: _retentionSteps, derivedFrom: _derivedFrom, ...header } = this.header;
    const copy = PlaytestArchive.create(db, { ...header, clip });
    const project = this.project();
    if (!project) throw new PlaytestArchiveError('invalid_archive', 'Playtest project snapshot is missing');
    copy.setProject(project);
    const startStep = Math.max(1, copy.replayStart);
    for (let start = startStep; start <= last; start += 32) {
      check();
      const end = Math.min(last, start + 31);
      // Normalize legacy gaps before dropping a predecessor. Dense clips must keep even an isolated empty receipt.
      const batch = this.framePage(chain, start, end, this.header.contract.storeHistoryMode !== 'dense');
      const ids = this.frameCoordinates(chain, start, end).map(item => item.frameId);
      transaction(db, () => copy.appendFrames('original', batch.map(item => item.frame), false,
        ids));
      await yieldPage();
    }
    const requirement = contract.historyRequirement;
    if (checkpoint && requirement && requirement !== 'diagnostic'
      && !checkpointHistorySatisfies(requirement, copy.checkpointStoreHistory('original', first), first, storeHistoryDurationMs,
        contract.variableDelta ? undefined : playtestSimulationStep(checkpoint), contract.version === 2 ? initial.store : undefined))
      throw new PlaytestArchiveError('checkpoint_unavailable', 'Insufficient checkpoint history at step ' + first);
    await this.copyClipObservations(db, chain, first, last, lastObservationId, check, yieldPage,
      preview && new Set(preview.notes.map(note => note.id)));
    if (!referenceAssets) await this.validateExecution({ check, yieldPage, assetsAlreadyVerified: true, assetReader,
      onAsset: asset => copy.addAsset(asset) });
    copy.finish('original', 'complete');
    if (selection && preview) {
      const actual = await copy.previewFeedbackDelivery({ ...selection, timeline: 'original' });
      if (actual.digest !== preview.digest || (await this.previewFeedbackDelivery(selection)).digest !== preview.digest)
        throw new PlaytestArchiveError('feedback_conflict', '导出内容与预览不一致，请重新预览');
    }
    return clip;
  }

  private async copyClipObservations(db: PlaytestDatabase, chain: PlaytestPath[], first: number, last: number,
    lastObservationId: number | undefined, check: () => void, yieldPage: () => void | Promise<void>, feedbackIds?: Set<number>) {
    const paths = chain.flatMap((entry, index) => [entry.id, this.prefixEnd(chain, index)]);
    const visible = chain.map(() => '(path=? AND step<=?)').join(' OR ');
    for (let cursor = 0; ;) {
      check();
      const rows = this.db.all(`SELECT id,step,kind,json FROM observations WHERE id>? AND step BETWEEN ? AND ?
        AND (? IS NULL OR id<=?) AND (${visible}) ORDER BY id LIMIT 64`,
      cursor, first, last, lastObservationId ?? null, lastObservationId ?? null, ...paths);
      if (!rows.length) break;
      transaction(db, () => {
        for (const { id, step, kind, json } of rows) {
          // Frame inputs and checkpoints are copied above. Don't include unrelated diagnostics in a scoped delivery.
          if (feedbackIds && (kind !== 'feedback' || !feedbackIds.has(Number(id)))) continue;
          db.exec("INSERT INTO observations VALUES (?,'original',?,?,?)", Number(id), Number(step), String(kind), String(json));
        }
      });
      cursor = Number(rows.at(-1)!.id);
      await yieldPage();
    }
  }

  private describeExcerpt(selected: PlaytestPath, first: number, last: number, anchor: number): PlaytestRangeExcerpt {
    if (last - first + 1 > MAX_PLAYTEST_EXCERPT_POSITIONS) throw Error('回放最多包含 600 个位置，请缩短区间');
    const { buildKey, artifactId, releaseId, recordingRun, contract, initial } = this.header;
    const updatedAt = this.updatedAt;
    return {
      version: 1,
      build: { buildKey, artifactId, releaseId },
      originalRunId: recordingRun.runId,
      ...(updatedAt !== undefined && { updatedAt }),
      timeline: { path: selected.id, committedThrough: selected.through, state: selected.state },
      range: { first, last, anchor, tickRate: contract.tickRate },
      ...(first === 0 ? { baseline: { store: initial.store, native: initial.native, assertions: initial.assertions } } : {}),
      frames: [],
    };
  }

  private async collectExcerpt<T extends PlaytestRangeExcerpt>(chain: PlaytestPath[], excerpt: T, yieldPage: () => void | Promise<void>) {
    const { first, last } = excerpt.range;
    let bytes = playtestBytes(playtestExcerptJSON(excerpt));
    if (bytes > MAX_PLAYTEST_EXCERPT_BYTES) throw Error('回放超过 8 MiB，请缩短区间');
    for (let step = Math.max(1, first); step <= last; step += 32) {
      const page = this.framePage(chain, step, Math.min(last, step + 31));
      for (const { frame, ownerPath } of page) {
        const { step, input, held, store, native, assertions, clock, kind, simulationStep, inputTimeMs, simulationTimeMs, deltaMs, storageOnly } = frame;
        const item = { step, input, held, store, native, assertions, clock, ownerPath: this.sourceOwnerPath(step) ?? ownerPath,
          ...(frame.inputEvidence && { inputEvidence: frame.inputEvidence }),
          ...(kind !== undefined && { kind, simulationStep, inputTimeMs, simulationTimeMs, deltaMs, storageOnly }) };
        bytes += playtestBytes(playtestExcerptJSON(item)) + (excerpt.frames.length ? 1 : 0);
        if (bytes > MAX_PLAYTEST_EXCERPT_BYTES) throw Error('回放超过 8 MiB，请缩短区间');
        excerpt.frames.push(item);
      }
      await yieldPage();
    }
    return excerpt;
  }

  private validatedFrameJSON(frame: unknown, step: number) {
    if (!this.validArchivedFrame(frame, step)) throw Error('Invalid playtest batch frame');
    if (this.header.contract.checkpointVersion === 1 && !this.header.clip?.replayPrefix && !validPlaytestCheckpointFields(frame, this.header.contract))
      throw Error('Invalid playtest batch checkpoint');
    const json = playtestJSON(frame);
    if (playtestBytes(json) > playtestFrameBudget(this.header.contract)) throw Error('Playtest frame exceeds budget');
    return json;
  }

  private encodedState(frame: Pick<PlaytestFrame, 'store' | 'storage'>): PlaytestObject {
    return this.header.frameStateEncoding === 'store-and-storage-v1'
      ? { store: frame.store, storage: frame.storage! } : frame.store;
  }

  private insertFrame(path: string, step: number, json: string, tail?: StoreTail, frameId: string = crypto.randomUUID()): StoreTail | undefined {
    if (!this.openedWithFrameIds) this.db.exec(createFrameIds);
    if (!this.storeDeltas) {
      this.db.exec('INSERT INTO frames VALUES (?,?,?)', path, step, json);
      this.db.exec('INSERT INTO frame_ids VALUES (?,?,?)', path, step, frameId);
      return;
    }
    // The exact validated JSON owns the frame data. Split it without reading the caller's frame again.
    const frame = JSON.parse(json) as PlaytestFrame;
    const state = this.encodedState(frame);
    const { store: _store, ...receipt } = frame;
    if (this.header.frameStateEncoding) delete receipt.storage;
    const previous = tail && step - tail.anchor < storeAnchorInterval ? tail.state : undefined;
    const encoded = encodePlaytestStore(state, previous);
    this.db.exec('INSERT INTO frames VALUES (?,?,?,?,?)', path, step, JSON.stringify(receipt), encoded.kind, encoded.json);
    this.db.exec('INSERT INTO frame_ids VALUES (?,?,?)', path, step, frameId);
    return { state, anchor: encoded.kind === 'full' ? step : tail!.anchor };
  }

  private captureWindow(path: string, window: number | boolean) {
    if (!this.strictRolling) return this.continuationWindow(typeof window === 'number' ? window : window ? undefined : 0);
    if (window === false || window === 0) return 0; // A live export can temporarily pin the prefix.
    if (path !== 'original' || window !== true && window !== this.header.retentionSteps)
      throw Error('Strict rolling requires the fixed window on the original timeline only');
    return this.header.retentionSteps!;
  }

  append(path: string, frames: readonly PlaytestFrame[], window: number | boolean = this.strictRolling && path === 'original',
    fence?: PlaytestWriteFence) {
    const retention = this.captureWindow(path, window);
    return this.write(() => {
      this.enableRetention(retention);
      const before = retention && this.strictRolling ? this.chain(path).at(-1)!.through : 0;
      const receipt = this.appendFrames(path, frames);
      if (retention && (!this.strictRolling
        || Math.floor(receipt.through / MAX_PLAYTEST_APPEND_FRAMES) > Math.floor(before / MAX_PLAYTEST_APPEND_FRAMES)))
        this.pruneWindow(path, retention, frames.at(-1));
      return receipt;
    }, fence);
  }

  private simulationPosition(frame: Pick<PlaytestFrame, 'step' | 'simulationStep' | 'simulationTimeMs'>) {
    return this.header.contract.variableDelta ? playtestSimulationTimeMs(frame) : playtestSimulationStep(frame);
  }

  private simulationPositionAt(chain: PlaytestPath[], step: number) {
    if (!this.strictRolling || !this.header.contract.inputFrames || chain.length !== 1)
      return this.simulationPosition(this.ownedFrames(chain, step, step)[0].frame);
    // The fixed-tick rolling window needs only the receipt clock, never the Store delta chain.
    const path = chain[0].id;
    const row = this.db.one('SELECT json FROM frames WHERE path=? AND step=? AND length(CAST(json AS BLOB))<=?',
      path, step, playtestFrameBudget(this.header.contract));
    try {
      if (typeof row?.json !== 'string') throw Error();
      const frame = JSON.parse(row.json);
      if (frame.step !== step || !Number.isSafeInteger(frame.simulationStep)
        || frame.simulationStep < 0 || frame.simulationStep > step) throw Error();
      return frame.simulationStep as number;
    } catch { throw new InvalidPlaytestFrame(path, step); }
  }

  private simulationWindow(steps: number) {
    return this.header.contract.variableDelta ? steps * (1000 / this.header.contract.tickRate) : steps;
  }

  /** First position at or after a simulation step, including input frames at the boundary. */
  private simulationBoundary(chain: PlaytestPath[], low: number, end: number, position: number, exclusive = false) {
    const search = this.simulationBoundaryPages(chain, low, end, position, exclusive);
    let part = search.next();
    while (!part.done) part = search.next();
    return part.value;
  }

  private *simulationBoundaryPages(chain: PlaytestPath[], low: number, end: number, position: number, exclusive: boolean): Generator<void, number> {
    let high = end + 1;
    while (low < high) {
      const mid = low + Math.floor((high - low) / 2);
      const at = mid === 0 ? 0 : this.simulationPositionAt(chain, mid);
      if (at < position || exclusive && at === position) low = mid + 1;
      else high = mid;
      yield;
    }
    return low;
  }

  feedbackRange(timeline: string, step: number, before: number, after: number, endAtFeedback?: true) {
    if (![before, after].every(size => Number.isSafeInteger(size) && size >= 0 && size < MAX_PLAYTEST_EXCERPT_POSITIONS))
      throw Error('回放选区的前后步数无效');
    if (endAtFeedback !== undefined && (endAtFeedback !== true || after !== 0))
      throw Error('A feedback-bounded clip cannot include later frames');
    const chain = this.chain(timeline);
    const position = this.simulationPosition(this.frameAt(chain, step).frame);
    const start = this.startOf(chain);
    const first = this.simulationBoundary(chain, start, step, position - this.simulationWindow(before));
    if (endAtFeedback) return { first: Math.max(first, start, step - MAX_PLAYTEST_EXCERPT_POSITIONS + 1), last: step };
    return { first, last: this.simulationBoundary(chain, step, chain.at(-1)!.through, position + this.simulationWindow(after), true) - 1 };
  }

  recentCaptureStart(path: string, firstCaptureStep: number, through: number, simulationSteps: number) {
    const chain = this.chain(path);
    const first = Math.max(firstCaptureStep, this.startOf(chain));
    const target = this.simulationPosition(this.frameAt(chain, through).frame) - this.simulationWindow(simulationSteps);
    return this.simulationBoundary(chain, first, through, target, this.header.contract.version === 1);
  }

  private windowStart(chain: PlaytestPath[], steps: number) {
    const { through, retainedFrom = 0 } = chain.at(-1)!;
    if (!this.header.contract.inputFrames) return Math.max(retainedFrom, through - steps);
    if (through === retainedFrom) return through;
    const cutoff = this.simulationPositionAt(chain, through) - this.simulationWindow(steps);
    return cutoff <= 0 ? retainedFrom : this.simulationBoundary(chain, Math.max(1, retainedFrom), through, cutoff);
  }

  /** A strict checkpoint needs all naturally retained commits, including the baseline's identity. */
  private strictCheckpoint(chain: PlaytestPath[], step: number) {
    const { contract, storeHistoryDurationMs, initial } = this.header;
    const first = Math.max(1, chain[0].retainedFrom ?? 0, step - 1);
    const rows = this.ownedFrames(chain, first, step);
    const row = rows.at(-1)!;
    const { frame, ownerPath } = row;
    if (ownerPath !== 'original') throw new PlaytestArchiveError('invalid_archive', 'Unexpected rolling checkpoint owner');
    const frameId = this.idAt(ownerPath, step);
    if (!frameId) throw new PlaytestArchiveError('invalid_archive', 'Missing rolling checkpoint identity');
    if (!validPlaytestCheckpoint(frame, contract)) return;
    assertPlaytestPointerFrame(contract, initial, frame, rows.at(-2)?.frame);
    const { history, coverage } = this.historyReceipt(this.checkpointHistoryPages(ownerPath, step, undefined, row));
    if (!history || coverage.status !== 'complete' || coverage.gaps.length
      || !checkpointHistorySatisfies(contract.historyRequirement, history, step, storeHistoryDurationMs,
        playtestSimulationStep(frame), initial.store)) return;
    return { frame, frameId, history, coverage };
  }

  // The old visible boundary may now be hidden. Its first matching simulation step
  // is determined by the physical root and the Store duration, not the capture window.
  private recoveryCheckpoint(chain: PlaytestPath[], root: number, visible: number,
    verified?: ReturnType<PlaytestArchive['strictCheckpoint']>) {
    const { contract, storeHistoryDurationMs } = this.header;
    const { frame, ownerPath } = this.ownedFrames(chain, root, root)[0];
    if (ownerPath !== 'original' || !this.idAt(ownerPath, root))
      throw new PlaytestArchiveError('invalid_archive', 'Missing rolling root identity');
    if (!frame.storeCommits?.length || !validPlaytestCheckpoint(frame, contract) || !playtestPointerRoot(frame)) return;
    const ticks = -fixedHistoryCutoffStep(0, storeHistoryDurationMs!, contract.tickRate);
    const target = playtestSimulationStep(frame) + ticks;
    if (!Number.isSafeInteger(ticks) || ticks <= 0 || !Number.isSafeInteger(target)) return;
    const step = contract.inputFrames ? this.simulationBoundary(chain, root, visible, target) : target;
    if (step <= root || step > visible) return;
    const result = step === visible && verified ? verified : this.strictCheckpoint(chain, step);
    if (result && playtestSimulationStep(result.frame) === target && result.coverage.fromStep === root) return result;
  }

  /** Recovery requires a strictly earlier checkpoint. Verification can include the boundary itself. */
  recoveryFor(timeline: string, target: number | undefined, frameId?: string, expectedRevision?: string, includeTarget = false) {
    if (expectedRevision !== undefined) this.readOptions({ expectedRevision });
    const at = this.resolvePosition({ timeline, step: target, frameId });
    const chain = this.chain(timeline);
    const visible = this.startOf(chain);
    this.requireStep(chain, at.step, visible);
    const root = chain[0].retainedFrom;
    if (!this.strictRolling || !root || visible <= root) return;
    if (!at.frameId) this.frameCoordinates(chain, at.step, at.step); // Numeric targets also require a recorded ID.
    const result = this.recoveryCheckpoint(chain, root, visible);
    if (result && (result.frame.step < at.step || includeTarget && result.frame.step === at.step)) return result;
  }

  /** Runs in the same transaction as the write that advanced this timeline. */
  private pruneWindow(path: string, retentionSteps: number, appended?: PlaytestFrame) {
    const paths = this.paths();
    const chain = this.chain(path, paths);
    // A derived clip can still own hidden execution frames. Release them only when
    // the replacement checkpoint itself lies in the visible range.
    const previous = this.replayStartFor(path);
    const through = chain.at(-1)!.through;
    const firstRetained = Math.max(previous, this.header.derivedFrom?.first ?? 0, 1);
    if (through <= firstRetained) return;
    let first = through - retentionSteps + 1;
    let nextRoot: { frame: PlaytestFrame; ownerPath: string } | undefined;
    if (this.strictRolling) {
      const visible = this.startOf(chain);
      if (visible <= firstRetained) return;
      const checkpoint = this.strictCheckpoint(chain, visible);
      if (!checkpoint) return;
      first = checkpoint.coverage.fromStep;
      if (first <= firstRetained || !this.recoveryCheckpoint(chain, first, visible, checkpoint)) return;
    } else if (this.header.contract.version === 2) {
      first = this.windowStart(chain, retentionSteps);
    } else if (this.header.contract.inputFrames) {
      const head = appended?.step === through ? appended : this.frameAt(chain, through).frame;
      const cutoff = this.simulationPosition(head) - this.simulationWindow(retentionSteps);
      if (cutoff < 0 || cutoff < this.simulationPosition(this.frameAt(chain, firstRetained).frame)) return;
      const nextStep = firstRetained + 1;
      const [next] = this.ownedFrames(chain, nextStep, nextStep);
      if (this.simulationPosition(next.frame) > cutoff) {
        nextRoot = next;
        first = nextStep;
      } else first = this.simulationBoundary(chain, nextStep + 1, through, cutoff, true);
    }
    if (first <= firstRetained) return;
    const { frame, ownerPath } = nextRoot ?? this.ownedFrames(chain, first, first)[0];
    if (!validPlaytestCheckpoint(frame, this.header.contract)
      || this.header.contract.version === 2 && !playtestPointerRoot(frame)) return;
    const saved = this.savedPlayhead();
    if (saved?.timeline === path && saved.step < first) this.clearExportedPlayhead();
    // The new root must be readable even after its Store delta base is gone.
    if (this.storeDeltas)
      this.db.exec("UPDATE frames SET store_kind='full',store_json=? WHERE path=? AND step=?", playtestJSON(this.encodedState(frame)), ownerPath, first);
    this.removeUnreferenced(
      this.observationWindows(chain, previous, first - 1),
      this.timelineCoverage(paths, path),
    );
    if (this.version === PLAYTEST_ROLLING_VERSION && paths.length === 1) {
      this.db.exec("UPDATE paths SET cut=? WHERE id='original'", first - 1);
      return;
    }
    if (this.version === PLAYTEST_ROLLING_VERSION) {
      this.db.exec(createPathRetention);
      this.db.exec('PRAGMA user_version=' + PLAYTEST_BRANCH_RETENTION_VERSION);
      this.version = PLAYTEST_BRANCH_RETENTION_VERSION;
    }
    this.db.exec('INSERT INTO path_retention VALUES (?,?) ON CONFLICT(path) DO UPDATE SET first=excluded.first', path, first);
  }

  private removeUnreferenced(
    windows: Iterable<{ path: string; from: number; to: number }>, coverage: Map<string, StepRange[]>,
  ) {
    // Archive exports include SQLite's freelist.
    this.db.exec('PRAGMA secure_delete=ON');
    const frameIds = this.hasFrameIds();
    for (const { path, from, to } of windows) {
      for (const range of unreferencedSteps({ from, to }, coverage.get(path) ?? [])) {
        if (frameIds) this.db.exec('DELETE FROM frame_ids WHERE path=? AND step BETWEEN ? AND ?', path, range.from, range.to);
        this.db.exec('DELETE FROM observations WHERE path=? AND step BETWEEN ? AND ?', path, range.from, range.to);
        this.db.exec('DELETE FROM frames WHERE path=? AND step BETWEEN ? AND ?', path, range.from, range.to);
      }
    }
  }

  private appendFrames(path: string, frames: readonly PlaytestFrame[], closedHead = false, frameIds?: readonly (string | undefined)[]) {
    if (!Array.isArray(frames) || !frames.length || frames.length > MAX_PLAYTEST_APPEND_FRAMES) throw Error('Invalid playtest batch');
    const first = frames[0]?.step;
    const last = first + (frames.length - 1);
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last > this.stepLimit) throw Error('Invalid playtest batch frame');
    const chain = this.chain(path);
    const timeline = chain.at(-1)!;
    if (!closedHead && last > timeline.through && timeline.state !== 'recording') throw Error('Playtest path is closed');
    if (first <= timeline.cut) throw Error('Invalid playtest batch frame');
    if (first > timeline.through + 1) throw Error('Playtest frame gap');
    const committed = first <= timeline.through ? this.readOwnFrames(path, first, Math.min(last, timeline.through)) : [];
    let tail: StoreTail | undefined;
    const replayStart = timeline.retainedFrom ?? clipReplayStart(this.header.clip);
    let previous = first > 1 && first > replayStart && (this.header.contract.inputFrames || frames[0]?.storeCommits !== undefined)
      ? this.ownedFrames(chain, first - 1, first - 1)[0].frame : undefined;
    if (this.storeDeltas && last > timeline.through && timeline.through > timeline.cut) {
      const base = committed.at(-1) ?? (previous?.step === timeline.through
        ? previous : this.readOwnFrames(path, timeline.through, timeline.through)[0]);
      tail = { state: this.encodedState(base), anchor: this.storeAnchor(path, timeline.through) };
    }
    for (const [index, frame] of frames.entries()) {
      const step = first + index;
      const json = this.validatedFrameJSON(frame, step);
      this.validateInputClock(frame, previous);
      if (step > timeline.through) {
        assertPlaytestPointerFrame(this.header.contract, this.header.initial, frame, previous);
        requireStoreTransition(frame, step === 1 ? this.header.initial.store : previous?.store);
      }
      previous = frame;
      if (step <= timeline.through) {
        if (playtestJSON(committed[index]) !== json) throw Error('Playtest frame conflicts with committed data');
      } else {
        tail = this.insertFrame(path, step, json, tail, frameIds?.[index]);
      }
    }
    if (last > timeline.through) this.db.exec('UPDATE paths SET through=? WHERE id=?', last, path);
    return { through: Math.max(last, timeline.through) };
  }

  private branchUsingSuffix(timeline: string, from: number, paths: readonly PlaytestPath[]) {
    return paths.find(path => path.parent === timeline && path.cut > from);
  }

  private requireContinuationStart(head: PlaytestPath, from: number, paths: readonly PlaytestPath[]) {
    if (this.strictRolling && head.id === 'original')
      throw new PlaytestArchiveError('not_ready', 'The strict rolling original is immutable. Create a branch instead.');
    if (head.state === 'recording')
      throw new PlaytestContinuationError('E_PLAYTEST_HEAD_BUSY', 'Playtest timeline is still recording');
    const first = Math.max(head.cut, head.retainedFrom ?? 0, this.header.derivedFrom?.first ?? 0);
    if (!Number.isSafeInteger(from) || from < first || from > head.through)
      throw new PlaytestContinuationError('E_PLAYTEST_STEP_RANGE',
        'Continuation start must be within ' + head.id + ':' + first + '–' + head.through);
    const child = this.branchUsingSuffix(head.id, from, paths);
    if (child) throw new PlaytestContinuationError('E_PLAYTEST_SUFFIX_OCCUPIED',
      'Cannot replace the suffix of ' + head.id + ' after step ' + from + ': ' + child.id + ' branches at step ' + child.cut);
  }

  private trimSuffix(path: string, from: number) {
    const saved = this.savedPlayhead();
    if (saved?.timeline === path && saved.step > from) this.clearExportedPlayhead();
    if (this.hasFrameIds()) this.db.exec('DELETE FROM frame_ids WHERE path=? AND step>?', path, from);
    this.db.exec('DELETE FROM frames WHERE path=? AND step>?', path, from);
    this.db.exec('DELETE FROM observations WHERE path=? AND step>?', path, from);
    this.db.exec('UPDATE paths SET through=? WHERE id=?', from, path);
  }

  planBranchTruncation(timeline: string, step: number, bindWriter = false) {
    this.requireContinuable();
    const paths = this.paths();
    const head = paths.find(path => path.id === timeline);
    if (!head) throw new PlaytestArchiveError('frame_unavailable', 'Playtest branch does not exist');
    this.requireContinuationStart(head, step, paths);
    const target = this.frameTarget(timeline, step);
    const last = this.frameTarget(timeline, head.through);
    return { timeline, step, frameId: target.frameId, head: last.step, headFrameId: last.frameId, removed: last.step - step,
      ...(bindWriter && { writer: this.generation(timeline, { operation: 'truncate', step, dataVersion: this.dataVersion(),
        ...this.suffixFeedback(timeline, step) }) }) };
  }

  truncateBranch(expected: ReturnType<PlaytestArchive['planBranchTruncation']>) {
    const truncated = this.write(() => {
      const plan = this.planBranchTruncation(expected.timeline, expected.step, expected.writer !== undefined);
      if (plan.writer !== expected.writer || plan.frameId !== expected.frameId || plan.head !== expected.head || plan.headFrameId !== expected.headFrameId)
        throw new PlaytestHeadChangedError('Playtest branch changed after planning truncation');
      if (plan.removed) this.trimSuffix(plan.timeline, plan.step);
      return plan;
    });
    if (truncated.removed) this.branchGenerations.delete(truncated.timeline);
    return truncated;
  }

  private suffixFeedback(path: string, from: number) {
    // Hash the feedback in the archive writer, including edits that keep the same row ID.
    const rows = this.db.all(`SELECT id,step,CASE WHEN total<=? THEN json END AS json FROM (
      SELECT id,step,json,bytes,sum(bytes) OVER (ORDER BY id) AS total FROM (
        SELECT id,step,json,2*length(CAST(json AS BLOB))+64 AS bytes
        FROM observations WHERE path=? AND step>? AND kind='feedback'
      )
    ) WHERE total-bytes<=? ORDER BY id`, MAX_PLAYTEST_EXCERPT_BYTES, path, from, MAX_PLAYTEST_EXCERPT_BYTES);
    if (rows.some(row => typeof row.json !== 'string'))
      throw new PlaytestArchiveError('unsupported', 'Too much suffix feedback to verify replacement. Fork from the frame instead.');
    return { suffixFeedbackDigest: pckMd5(new TextEncoder().encode(JSON.stringify(rows))), suffixFeedbackCount: rows.length };
  }

  continuationExpectation(timeline: string, step: number | undefined, frameId?: string): PlaytestContinuationExpectation {
    this.requireContinuable();
    return transaction(this.db, () => {
      const paths = this.paths();
      const chain = this.chain(timeline, paths);
      const head = chain.at(-1)!;
      const source = this.frameTarget(timeline, step ?? (frameId === undefined ? head.through : undefined), frameId);
      const headFrameId = this.frameTarget(timeline, head.through).frameId;
      if (!source.frameId || !headFrameId)
        throw new PlaytestArchiveError('unsupported', 'Replacement requires stable frame IDs. Fork from the frame instead.');
      const intent: PlaytestContinuationExpectation['intent'] = this.strictRolling && head.id === 'original'
        || source.step === 0 || source.step < head.cut || this.branchUsingSuffix(timeline, source.step, paths)
        ? 'fork' : source.step === head.through ? 'append' : 'replace';
      if (intent === 'fork') this.requireForkParent(timeline);
      if (intent === 'fork' && paths.length >= 128) throw Error('Branch exceeds capacity');
      const plan = { head, source: { timeline, step: source.step, frameId: source.frameId }, headFrameId,
        dataVersion: this.dataVersion(), intent, ...this.suffixFeedback(timeline, source.step) };
      return { ...plan, generation: this.generation(timeline, plan) };
    }, 'BEGIN');
  }

  private prepareFirstContinuation(request: PlaytestFirstContinuationRequest): PreparedFirstContinuation {
    this.requireContinuable();
    const { mode } = request;
    const head = mode === 'replace' ? request.expected.head : undefined;
    const expected = head && { id: head.id, parent: head.parent, cut: head.cut, state: head.state,
      through: head.through, retainedFrom: head.retainedFrom ?? 0 };
    const id = mode === 'fork' ? request.id : request.fallback;
    const { timeline, step, frameId } = mode === 'fork'
      ? { timeline: request.parent, step: request.cut, frameId: request.frameId } : request.expected.source;
    const window = this.branchWindow(request.window ?? 0);
    if (typeof id !== 'string' || !pathPattern.test(id) || typeof timeline !== 'string' || !pathPattern.test(timeline)
      || id === 'original' || id === timeline
      || !Number.isSafeInteger(step) || step < 0 || step >= (window ? Number.MAX_SAFE_INTEGER : this.stepLimit)
      || step === 0 && frameId !== this.idAt('original', 0)
      || expected && (!Number.isSafeInteger(expected.through) || step > expected.through)
      || (mode === 'replace' || request.origin !== undefined) && !validBranchOrigin(request.origin!, step, this.header.contract))
      throw Error('Invalid playtest first continuation');
    const source = { timeline, step, ...(frameId === undefined ? {} : { frameId }) };
    const origin = request.origin && branchOriginData(request.origin);
    const boundary = mode === 'replace' ? {
      headFrameId: request.expected.headFrameId, suffixFeedbackDigest: request.expected.suffixFeedbackDigest,
      intent: request.expected.intent, suffixFeedbackCount: request.expected.suffixFeedbackCount,
    } : undefined;
    if (boundary && (timeline !== expected!.id || !isPlaytestFrameId(frameId) || !isPlaytestFrameId(boundary.headFrameId)
      || !/^[a-f0-9]{32}$/.test(boundary.suffixFeedbackDigest) || !Number.isSafeInteger(boundary.suffixFeedbackCount)
      || boundary.intent !== 'fork' && (step === 0 || boundary.intent !== (step === expected!.through ? 'append' : 'replace'))))
      throw Error('Invalid playtest replacement expectation');
    const identity = canonicalIdentityJson({ mode, source, window, ...(origin && { origin }), ...(expected && { head: expected }),
      ...(request.expected && { generation: request.expected.generation, dataVersion: request.expected.dataVersion }),
      ...boundary });
    const requestFingerprint = pckMd5(new TextEncoder().encode(identity));
    return { id, source, first: step + 1, json: this.validatedFrameJSON(request.frame, step + 1), window, requestFingerprint, origin, expected };
  }

  private readFirstContinuation({ id, source, first, json, requestFingerprint, origin, expected, window }: PreparedFirstContinuation,
    receiptOnly = false) {
    const conflict = () => new PlaytestWriteConflictError('Playtest continuation conflicts with committed data');
    const read = (path: string, frameId?: string) => {
      const current = this.paths().find(item => item.id === path);
      if (!current || current.through < first || frameId !== undefined && frameId !== this.idAt(path, first)) throw conflict();
      if (receiptOnly && (current.state !== 'recording' || current.through !== first)) throw conflict();
      let recorded: PlaytestFrame;
      try { [recorded] = this.readOwnFrames(path, first, first); }
      catch (error) { if (error instanceof InvalidPlaytestFrame) throw conflict(); else throw error; }
      if (playtestJSON(recorded) !== json) throw conflict();
      return { path, through: current.through };
    };
    // A deleted branch's origin can survive as history on its promoted child.
    const saved = this.db.all(`SELECT path,step,kind,json FROM observations
      WHERE (kind IN ('head-replace','head-append') OR (kind='branch-origin' AND path=?))
        AND json_extract(json,'$.continuationId')=? LIMIT 2`, id, id);
    if (saved.length) {
      const { path, step, kind, json: payload } = saved[0];
      const replacing = expected && source.step < expected.through;
      const matches = kind === 'branch-origin' ? path === id && step === first
        : expected && path === source.timeline && step === (replacing ? source.step : first)
          && kind === (replacing ? 'head-replace' : 'head-append');
      if (saved.length !== 1 || !matches) throw conflict();
      const data = JSON.parse(String(payload));
      if (data.requestFingerprint !== requestFingerprint || !isPlaytestFrameId(data.firstFrameId)) throw conflict();
      return read(String(path), data.firstFrameId);
    }
    if (receiptOnly) return;
    const branch = this.db.one('SELECT parent,cut FROM paths WHERE id=?', id);
    if (!branch) return;
    if (window || branch.parent !== source.timeline || branch.cut !== source.step) throw conflict();
    const origins = this.db.all("SELECT json FROM observations WHERE path=? AND step=? AND kind='branch-origin' LIMIT 2", id, first);
    if (origin ? origins.length !== 1 || origins[0].json !== playtestJSON(origin) : origins.length) throw conflict();
    if (source.frameId !== undefined) this.resolvePosition({ ...source, timeline: id });
    return read(id);
  }

  /** A lost ACK after reopening grants permission to look up the exact receipt, never to issue a new write. */
  recoverFirstContinuation(request: PlaytestFirstContinuationRequest) {
    const attempt = this.prepareFirstContinuation(request);
    return transaction(this.db, () => this.readFirstContinuation(attempt, true), 'BEGIN');
  }

  /** Decide where to record and commit the first frame together on the browser's exclusive archive handle. */
  continueAndAppendFirst(expectation: PlaytestContinuationExpectation, fallback: string, frame: PlaytestFrame, origin: PlaytestBranchOrigin, window = 0, fence?: PlaytestWriteFence) {
    const attempt = this.prepareFirstContinuation({ mode: 'replace', expected: expectation, fallback, frame, origin, window });
    const { source, first, json, window: retention } = attempt;
    const { head: expected, headFrameId, suffixFeedbackDigest } = expectation;
    const { step: from } = source;
    const { id, through: head } = expected;
    const capture = attempt.origin!;
    const replacing = from < head;
    const kind = replacing ? 'head-replace' : 'head-append';
    const receiptStep = replacing ? from : first;
    return this.write(() => {
      const saved = this.readFirstContinuation(attempt);
      if (saved) return { path: saved.path, through: saved.through };
      this.assertWriteSource(expectation, source);
      try { this.resolvePosition(source); }
      catch (error) {
        if (error instanceof PlaytestArchiveError && error.code === 'frame_unavailable')
          throw new PlaytestHeadChangedError('Playtest replacement anchor changed for ' + id);
        throw error;
      }
      const paths = this.paths();
      const current = paths.find(path => path.id === id);
      if (!current || current.parent !== expected.parent || current.cut !== expected.cut
        || (current.retainedFrom ?? 0) !== (expected.retainedFrom ?? 0)
        || current.state !== expected.state || current.through !== head
        || this.frameTarget(id, head).frameId !== headFrameId)
        throw new PlaytestHeadChangedError('Playtest HEAD changed for ' + id);
      // A preflight that promised to preserve the suffix may never become destructive,
      // even if the last branch using that suffix disappeared before the first input.
      if (expectation.intent === 'fork') {
        this.enableRetention(retention);
        return { path: fallback, ...this.writeFirstBranchFrame(id, from, attempt) };
      }
      try { this.requireContinuationStart(current, from, paths); }
      catch (error) {
        if (error instanceof PlaytestContinuationError
          && (error.code === 'E_PLAYTEST_SUFFIX_OCCUPIED' || error.code === 'E_PLAYTEST_STEP_RANGE' && from < current.cut)) {
          this.enableRetention(retention);
          return { path: fallback, ...this.writeFirstBranchFrame(id, from, attempt) };
        }
        throw error;
      }
      if (replacing && this.suffixFeedback(id, from).suffixFeedbackDigest !== suffixFeedbackDigest)
        throw new PlaytestHeadChangedError('Playtest suffix feedback changed for ' + id);
      this.frames(id, from, from);
      this.enableRetention(retention);
      const firstFrameId = crypto.randomUUID();
      const receipt = { ...capture, continuationId: fallback, previousHead: head, from, through: first,
        firstFrameId, requestFingerprint: attempt.requestFingerprint };
      if (replacing) {
        // Write the receipt at the retained step before pruning observation IDs.
        this.recordObservation(id, receiptStep, kind, receipt);
        this.trimSuffix(id, from);
      }
      this.db.exec("UPDATE paths SET state='recording' WHERE id=?", id);
      this.appendFrames(id, [JSON.parse(json) as PlaytestFrame], false, [firstFrameId]);
      if (!replacing) this.recordObservation(id, receiptStep, kind, receipt);
      return { path: id, through: first };
    }, fence);
  }

  private async continuationBaseDigest(path: string, from: number, head: number, check: () => void) {
    const frames = await this.timelineDigest(path, head, check);
    if (from === head) return frames;
    const observations: string[] = [];
    let after = 0;
    while (true) {
      check();
      // A replacement can leave the same frame values and numeric HEAD.
      const rows = this.db.all(`SELECT id,step,kind,json FROM observations
        WHERE path=? AND (step>? OR kind='head-replace') AND id>? ORDER BY id LIMIT 32`,
        path, from, after);
      if (!rows.length) break;
      observations.push(await playtestDigest(new TextEncoder().encode(playtestJSON(rows))));
      after = Number(rows.at(-1)!.id);
      if (rows.length < 32) break;
    }
    check();
    return playtestDigest(new TextEncoder().encode(playtestJSON({ from, frames, observations })));
  }

  /** Open the selected timeline on an isolated capture copy. */
  async prepareContinuationCapture(id: string, { from, frameId, expectHead, check = () => {}, window = 0 }: {
    from?: number; frameId?: string; expectHead?: number; check?: () => void; window?: number;
  } = {}) {
    this.requireContinuable();
    const paths = this.paths();
    const head = paths.find(path => path.id === id);
    if (expectHead !== undefined && head?.through !== expectHead)
      throw new PlaytestHeadChangedError('Playtest HEAD changed for ' + id + ' (expected ' + expectHead + ', found ' + (head?.through ?? 'missing') + ')');
    if (!head) throw Error('Unknown playtest timeline');
    const start = frameId === undefined ? from ?? head.through : this.resolvePosition({ timeline: id, step: from, frameId }).step;
    this.requireContinuationStart(head, start, paths);
    // Pin even an implicit HEAD before any capture writes change the copy's revision.
    const revision = this.revision;
    const sourceId = this.frameTarget(id, start).frameId;
    if (!revision || !sourceId) throw new PlaytestArchiveError('invalid_archive', 'Missing continuation source identity');
    const expected: PlaytestContinuationHead = { ...head, source: { revision, frameId: sourceId } };
    // The execution audit runs after trimming and cannot check a discarded suffix.
    if (this.header.contract.version === 2 && start < head.through) await this.auditFrames({ check });
    const baseSha256 = start < head.through ? await this.continuationBaseDigest(id, start, head.through, check) : undefined;
    check();
    const retention = this.branchWindow(window);
    this.write(() => {
      this.enableRetention(retention);
      if (start < head.through) this.trimSuffix(id, start);
      this.db.exec("UPDATE paths SET state='recording' WHERE id=?", id);
    });
    return { head: expected, start, baseSha256 };
  }

  /** Verify the captured HEAD, then replace its exclusive suffix and append in the same transaction. */
  async appendAtHead(expected: PlaytestContinuationHead, baseSha256: string, through: number,
    read: (first: number, last: number) => readonly PlaytestFrame[], origin: PlaytestBranchOrigin,
    check = () => {}, from = expected.through, frameId?: string, window?: number,
    terminalState: 'complete' | 'state-condition-not-met' = 'complete') {
    this.requireContinuable();
    const retention = this.branchWindow(window);
    const { id, parent, cut, state, through: head } = expected;
    if (!Number.isSafeInteger(head) || head < 0 || state === 'recording' || !digestPattern.test(baseSha256)
      || !Number.isSafeInteger(through) || through <= from || through > (retention ? Number.MAX_SAFE_INTEGER : this.stepLimit)
      || !validBranchOrigin(origin, from, this.header.contract)
      || terminalState !== 'complete' && terminalState !== 'state-condition-not-met')
      throw Error('Invalid playtest HEAD append');
    check();
    const version = this.version;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      check();
      const paths = this.paths();
      const current = paths.find(path => path.id === id);
      if (!current || current.through !== head || current.parent !== parent || current.cut !== cut || current.state !== state
        || (current.retainedFrom ?? 0) !== (expected.retainedFrom ?? 0))
        throw new PlaytestHeadChangedError('Playtest HEAD changed for ' + id + ' (expected ' + head + ', found ' + (current?.through ?? 'missing') + ')');
      if (!expected.source || expected.source.revision !== this.revision
        || expected.source.frameId !== this.frameTarget(id, from).frameId)
        throw new PlaytestHeadChangedError('Playtest continuation source changed at ' + id + ':' + from);
      if (frameId !== undefined) this.resolvePosition({ timeline: id, step: from, frameId });
      this.requireContinuationStart(current, from, paths);
      const replacing = from < head;
      if (await this.continuationBaseDigest(id, from, head, check) !== baseSha256)
        throw new PlaytestHeadChangedError((replacing ? 'Playtest continuation base changed at ' : 'Playtest prefix changed at ') + id + ':' + head);
      this.enableRetention(retention);
      const capture = {
        previousHead: head, run: origin.run, captureId: origin.captureId,
        ...(origin.restoredFrom === undefined ? {} : { restoredFrom: origin.restoredFrom }),
      };
      if (replacing) {
        // Reserve a new observation ID before deleting old observations so existing IDs cannot be reused.
        this.recordObservation(id, from, 'head-replace', { ...capture, from, through, baseSha256 });
        this.trimSuffix(id, from);
      }
      for (let first = from + 1; first <= through; first += 32) {
        check();
        const last = Math.min(first + 31, through);
        const batch = read(first, last);
        if (!Array.isArray(batch) || batch.length !== last - first + 1 || batch[0]?.step !== first)
          throw Error('Incomplete playtest HEAD append');
        this.appendFrames(id, batch, true);
      }
      this.db.exec('UPDATE paths SET state=? WHERE id=?', terminalState, id);
      if (!replacing) this.recordObservation(id, head + 1, 'head-append', { ...capture, prefixSha256: baseSha256 });
      if (terminalState !== 'complete') this.recordObservation(id, through, 'recording-result', {
        ok: false, reason: terminalState, committedThrough: through, acceptedThrough: through, firstMissing: through + 1,
      });
      if (retention) this.pruneWindow(id, retention);
      check();
      const updatedAt = writeArchiveUpdatedAt(this.db);
      const committedFrameId = this.idAt(id, through);
      const committedRevision = this.revision;
      if (!committedFrameId || !committedRevision)
        throw new PlaytestArchiveError('invalid_archive', 'Missing continuation result identity');
      this.db.exec('COMMIT');
      this.committedTime = updatedAt;
      return { through, committedFrameId, committedRevision };
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* SQLite may already have rolled back an I/O failure. */ }
      this.version = version;
      throw error;
    }
  }

  finish(path: string, state: string, window: number | boolean = false, fence?: PlaytestWriteFence) {
    if (!/^[a-z-]{1,40}$/.test(state) || state === 'recording') throw Error('Invalid playtest terminal state');
    const retention = this.captureWindow(path, window) || (this.strictRolling && path === 'original' ? this.header.retentionSteps! : 0);
    return this.write(() => {
      const chain = this.chain(path);
      const { state: current, through } = chain.at(-1)!;
      if (current !== 'recording' && current !== state)
        throw new PlaytestWriteConflictError('Playtest timeline already ended as ' + current);
      if (current === 'recording') {
        if (retention && this.hasRollingRetention) this.pruneWindow(path, retention);
        this.db.exec("UPDATE paths SET state=? WHERE id=? AND state='recording'", state, path);
      }
      return { path, state, through };
    }, fence);
  }

  private async encodeVerifiedAsset({ path, sha256, bytes }: PlaytestAsset, shared: boolean) {
    if (!shared) return encodeAsset(bytes);
    if (!this.db.engineCache || path.startsWith('packs/')) throw Error('Cannot share playtest asset ' + path);
    await this.db.engineCache.put(sha256, bytes);
    return { encoding: 'shared', bytes: new Uint8Array() };
  }

  async addAsset(asset: PlaytestAsset, shared = false) {
    const { path, sha256 } = asset;
    if (!playtestAssetName(path) || !digestPattern.test(sha256) || !(asset.bytes instanceof Uint8Array)
      || !asset.bytes.length || asset.bytes.length > PLAYTEST_ASSET_BYTES) throw Error('Invalid playtest asset ' + path);
    const bytes = new Uint8Array(asset.bytes);
    if (await playtestDigest(bytes) !== sha256) throw Error('Invalid playtest asset ' + path);
    const stored = await this.encodeVerifiedAsset({ path, sha256, bytes }, shared === true);
    this.db.exec('INSERT INTO assets VALUES (?,?,?,?,?)', path, sha256, bytes.length, stored.encoding, stored.bytes);
  }

  get sharedEngine() { return !!this.db.one("SELECT 1 FROM assets WHERE encoding='shared' LIMIT 1"); }

  /** Validate and convert an unpublished copy in one pass. Discard it on failure. */
  async repackEngine(mode: EngineMode, { check, yieldPage }: { check?: () => void; yieldPage?: () => void | Promise<void> } = {}) {
    await this.validatePortable({ check, yieldPage, onAsset: async (asset, current) => {
      if (!current || current === mode) return;
      const stored = await this.encodeVerifiedAsset(asset, mode === 'shared');
      this.db.exec('UPDATE assets SET encoding=?,bytes=? WHERE path=? AND sha256=?',
        stored.encoding, stored.bytes, asset.path, asset.sha256);
    } });
    if (mode === 'shared') this.db.exec('VACUUM');
    if (this.sharedEngine !== (mode === 'shared'))
      throw new PlaytestArchiveError('invalid_archive', 'Unexpected engine storage mode after conversion');
  }

  assetEntries() {
    return this.db.all(`SELECT ${assetColumns} FROM assets ORDER BY path LIMIT 2049`).map(assetReceipt);
  }

  private async readAsset(path: string, verified: boolean): Promise<PlaytestAsset> {
    if (!playtestAssetName(path)) throw Error('Invalid playtest asset path');
    const row = this.db.one(`SELECT ${assetColumns},bytes FROM assets WHERE path=? AND length(bytes)<=?`, path, PLAYTEST_ASSET_BYTES);
    if (!row) throw new PlaytestArchiveError('missing_asset', 'Missing or oversized playtest asset ' + path);
    const { sha256, byteLength: size, encoding } = assetReceipt(row);
    if (!(row.bytes instanceof Uint8Array))
      throw new PlaytestArchiveError('corrupt_asset', 'Invalid playtest asset ' + path);
    let bytes = row.bytes;
    if (encoding === 'shared') {
      if (!this.db.engineCache) throw new PlaytestArchiveError('missing_asset', 'Missing shared engine for ' + path);
      bytes = await this.db.engineCache.get(sha256, size);
    } else if (encoding === 'zlib') {
      try { bytes = await inflateAsset(bytes, size); }
      catch { throw new PlaytestArchiveError('corrupt_asset', 'Invalid compressed asset ' + path); }
    }
    // Shared bytes can change independently of this database and its revision.
    if (bytes.length !== size || (!verified || encoding === 'shared') && await playtestDigest(bytes) !== sha256)
      throw new PlaytestArchiveError('corrupt_asset', 'Invalid playtest asset ' + path);
    return { path, sha256, bytes };
  }

  asset(path: string): Promise<PlaytestAsset> {
    return this.readAsset(path, false);
  }

  /** Stable logical digest. Transport and SQL page boundaries never enter the hash. */
  async logicalTimelineDigest(path: string, through: number, from = this.replayStartFor(path), check: () => void = () => {}, originalIds = false) {
    const chain = this.chain(path);
    const start = this.replayStartFor(path);
    this.requireStep(chain, from, start);
    this.requireStep(chain, through, start);
    if (from > through) throw new PlaytestArchiveError('frame_unavailable', 'Digest start is after its end');
    const encode = new TextEncoder();
    const digest = (data: unknown) => playtestDigest(encode.encode(playtestJSON(data)));
    const revision = this.revision;
    const leaves: string[] = [], ids: string[] = [];
    let missingIds = 0;
    if (from === 0) {
      leaves.push(await digest(this.header.initial));
      ids.push(await digest([0, this.idAt('original', 0)]));
    }
    for (let first = Math.max(1, from); first <= through; first += 64) {
      check();
      const end = Math.min(through, first + 63);
      const frames = this.replayFrames(path, first, end);
      const positions = this.frameCoordinates(chain, first, end);
      leaves.push(...await Promise.all(frames.map(digest)));
      ids.push(...await Promise.all(positions.map(({ step, frameId, ownerPath }) => {
        if (originalIds && this.version === PLAYTEST_EXPERIMENTAL_VERSION && frameId
          && this.db.one('SELECT 1 FROM replay_legacy_ids WHERE frame_id=? AND path=? AND step=?', frameId, ownerPath, step))
          frameId = undefined;
        if (!frameId) missingIds++;
        return digest([step, ownerPath, frameId ?? null]);
      })));
    }
    const content = await digest(leaves);
    const identities = await digest(ids);
    const proof = await digest({ version: 1, source: this.header.recordingRun, path, from, through, content, identities });
    check();
    if (this.revision !== revision) throw new PlaytestHeadChangedError('Archive changed during digest');
    return { path, from, through, content, identities, missingIds, proof };
  }

  async migrationEvidence(check: () => void = () => {}) {
    await this.auditFrames({ check });
    const paths = this.paths();
    const timelines = [];
    for (const path of paths) {
      // v1/v2 omit the zero start that v9 reports for retention-capable recordings.
      if (!this.header.clip && declaresCheckpointRetention(this.header.contract)) path.retainedFrom ??= 0;
      timelines.push(await this.logicalTimelineDigest(path.id, path.through, undefined, check, true));
    }
    const digest = await playtestDigest(new TextEncoder().encode(playtestJSON({ header: this.header, paths, timelines })));
    return { digest, timelines };
  }

  /** Called only on an unpublished backup. Preserve missing historical IDs as positional references. */
  async migrateStagedCopy(check: () => void = () => {}) {
    const sourceVersion = this.version;
    if (sourceVersion >= PLAYTEST_EXPERIMENTAL_VERSION) throw Error('Archive is already v9');
    const before = await this.migrationEvidence(check);
    const db = this.db;
    transaction(db, () => {
      check();
      if (!this.storeDeltas) {
        db.exec("ALTER TABLE frames ADD COLUMN store_kind TEXT NOT NULL DEFAULT 'full'");
        db.exec("ALTER TABLE frames ADD COLUMN store_json TEXT NOT NULL DEFAULT '{}'");
        for (const { id } of this.paths()) {
          let after = 0;
          for (;;) {
            check();
            const rows = db.all('SELECT step,json FROM frames WHERE path=? AND step>? ORDER BY step LIMIT 64', id, after);
            if (!rows.length) break;
            for (const row of rows) {
              const { store, ...receipt } = JSON.parse(row.json as string);
              after = row.step as number;
              db.exec('UPDATE frames SET json=?,store_json=? WHERE path=? AND step=?', JSON.stringify(receipt), JSON.stringify(store), id, after);
            }
          }
        }
        db.exec("CREATE INDEX IF NOT EXISTS frames_full_store ON frames(path, step) WHERE store_kind='full'");
      }
      if (sourceVersion < PLAYTEST_BRANCH_RETENTION_VERSION) db.exec(createPathRetention);
      db.exec(createFrameIds);
      db.exec(createReplayFormat);
      db.exec('UPDATE replay_format SET source_version=?,source_digest=? WHERE id=1', sourceVersion, before.digest);
      for (const path of this.paths()) {
        let after = 0;
        for (;;) {
          check();
          const missing = db.all(`SELECT f.step FROM frames f LEFT JOIN frame_ids i ON i.path=f.path AND i.step=f.step
            WHERE f.path=? AND f.step>? AND i.frame_id IS NULL ORDER BY f.step LIMIT 128`, path.id, after);
          if (!missing.length) break;
          for (const row of missing) {
            after = row.step as number;
            const id = crypto.randomUUID();
            db.exec('INSERT INTO frame_ids VALUES(?,?,?)', path.id, after, id);
            db.exec('INSERT INTO replay_legacy_ids VALUES(?,?,?)', id, path.id, after);
          }
        }
      }
      db.exec('PRAGMA user_version=9');
      writeArchiveUpdatedAt(db);
    });
    const copy = PlaytestArchive.open(db);
    const after = await copy.migrationEvidence(check);
    if (before.digest !== after.digest) throw Error('Migrated playtest differs from its source');
    return { sourceVersion, schemaVersion: copy.schemaVersion, ...after };
  }

  async timelineDigest(path: string, through: number, check: () => void = () => {}, from?: number) {
    const chain = this.chain(path);
    const start = this.replayStartFor(path);
    this.requireStep(chain, through, start);
    if (from !== undefined) {
      this.requireStep(chain, from, start);
      if (from > through) throw new PlaytestArchiveError('frame_unavailable', 'Digest start is after its end');
    }
    const digest = (value: unknown) => playtestDigest(new TextEncoder().encode(playtestJSON(value)));
    const chunks: string[] = [];
    for (let first = Math.max(1, from ?? start); first <= through; first += 32) {
      check();
      chunks.push(await digest(this.replayFrames(path, first, Math.min(through, first + 31))));
    }
    check();
    return digest({ header: this.header, path, through, ...(from === undefined ? {} : { from }), chunks });
  }

  addFeedback(timeline: string, step: number | undefined, text: string, frameId?: string, feedbackId?: string) {
    if (feedbackId !== undefined && frameId === undefined) throw Error('A supplied feedback ID requires a frame ID when adding feedback');
    return this.writeFeedback(timeline, step, text, { frameId, feedbackId: feedbackId ?? crypto.randomUUID(), operation: 'add' });
  }

  updateFeedback(timeline: string, step: number | undefined, text: string, feedbackId: string, frameId?: string) {
    return this.writeFeedback(timeline, step, text, { frameId, feedbackId, operation: 'update' });
  }

  private writeFeedback(timeline: string, step: number | undefined, text: string, { frameId, feedbackId, operation }: {
    frameId?: string; feedbackId: string; operation: 'add' | 'update';
  }) {
    if (typeof text !== 'string' || !text.trim()) throw Error('Expected nonempty playtest feedback');
    return this.write(() => {
      const target = this.frameTarget(timeline, step, frameId);
      const existing = this.feedbackRow(feedbackId);
      if (existing) {
        if (existing.path !== timeline || existing.step !== target.step)
          throw new PlaytestArchiveError('feedback_conflict', 'Feedback ID belongs to another timeline or step');
        const note = this.readFeedback(existing, target.frameId);
        if (note.text === text) return note;
        if (operation === 'add')
          throw new PlaytestArchiveError('feedback_conflict', 'Feedback text differs for this ID. Use feedback update to edit it.');
        const json = playtestObservationJSON({ ...JSON.parse(String(existing.json)), text });
        this.db.exec('UPDATE observations SET json=? WHERE id=?', json, note.id);
        return { ...note, text };
      }
      if (operation === 'update') throw new PlaytestArchiveError('feedback_unavailable', 'Feedback ID does not exist');
      this.insertObservation(timeline, target.step, 'feedback',
        { text, feedbackId, ...(target.frameId === undefined ? {} : { frameId: target.frameId }) });
      const row = this.db.one('SELECT id,path,step,json FROM observations WHERE id=last_insert_rowid()');
      if (!row) throw Error('Missing receipt for playtest feedback');
      return this.readFeedback(row, target.frameId);
    });
  }

  addObservation(path: string, step: number, kind: string, data: unknown, frameId?: string) {
    this.write(() => this.recordObservation(path, step, kind, data, frameId));
  }

  private recordObservation(path: string, step: number, kind: string, data: unknown, frameId?: string) {
    if (!pathPattern.test(kind)) throw Error('Invalid playtest observation kind');
    const chain = this.chain(path);
    this.requireStep(chain, step);
    if (frameId !== undefined) this.resolvePosition({ timeline: path, step, frameId });
    if (kind === 'feedback') {
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Invalid playtest feedback');
      const { frameId: _provided, ...feedback } = data as Record<string, unknown>;
      const id = this.idAt(this.frameAt(chain, step).ownerPath, step);
      data = { ...feedback, ...(id === undefined ? {} : { frameId: id }) };
    }
    this.insertObservation(path, step, kind, data);
  }

  private insertObservation(path: string, step: number, kind: string, data: unknown) {
    this.db.exec('INSERT INTO observations(path,step,kind,json) VALUES (?,?,?,?)', path, step, kind, playtestObservationJSON(data));
  }

  observations(path: string, after = 0, step: number | null = null) {
    const first = this.hasRollingRetention ? this.visibleStartFor(path) : 0;
    if (this.strictRolling && step !== null) this.requireStep(this.chain(path), step, first);
    return this.db.all('SELECT id,path,step,kind,json FROM observations WHERE path=? AND id>? AND step>=? AND (? IS NULL OR step=?) ORDER BY id LIMIT 64',
      path, after, first, step, step)
      .map(row => {
        const { ownerPath: _ownerPath, ...observation } = this.readObservation(row);
        return observation;
      });
  }

  private readObservation(row: Record<string, unknown>): PlaytestObservation {
    const kind = String(row.kind);
    const data = JSON.parse(String(row.json));
    if ((kind === 'branch-origin' || kind === 'head-replace' || kind === 'head-append') && typeof data?.requestFingerprint === 'string') {
      delete data.requestFingerprint;
      delete data.firstFrameId;
      if (kind === 'branch-origin') delete data.continuationId;
    }
    return { id: Number(row.id), ownerPath: String(row.path), step: Number(row.step), kind, data };
  }
}
