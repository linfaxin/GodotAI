import { CAPTURE_PART_BYTES } from './capture-frame-parts.js';
export { CAPTURE_PART_BYTES, CAPTURE_FRAME_BYTES, CaptureCapacityError, splitCaptureFrame } from './capture-frame-parts.js';
import { playtestDigest } from './archive.js';

/** Shared staging bound for a queued batch, separate from the archive format's frame limit. */
export const CAPTURE_STAGING_BYTES = 2 * 1024 * 1024;
const maxPayload = CAPTURE_STAGING_BYTES + 1_024;
const transferTimeout = 30_000;
export interface CaptureManifest {
  id: string;
  scope: string;
  size: number;
  count: number;
  digest: string;
}
interface CapturePart {
  manifest: CaptureManifest;
  index: number;
  bytes: Uint8Array;
  digest: string;
}

/** Bind the bytes to the intended operation, writer and first admitted position. */
export function captureScope(op: string, archive?: string, epoch?: number, path?: string, step?: number) {
  return JSON.stringify([op, archive, epoch, path, step]);
}

// Exactly one chunk is posted at a time. The caller must send the manifest with
// its normal operation after all chunks have been acknowledged.
export async function transferCapture(scope: string, bytes: Uint8Array, send: (part: CapturePart) => Promise<void>) {
  if (!bytes.length || bytes.length > maxPayload) throw Error('Capture payload exceeds staging budget');
  const count = Math.ceil(bytes.length / CAPTURE_PART_BYTES);
  const manifest = { id: crypto.randomUUID(), scope, size: bytes.length, count, digest: await playtestDigest(bytes) };
  for (let index = 0; index < count; index++) {
    const part = bytes.slice(index * CAPTURE_PART_BYTES, (index + 1) * CAPTURE_PART_BYTES);
    await send({ manifest, index, bytes: part, digest: await playtestDigest(part) });
  }
  return manifest;
}

function matches(a: CaptureManifest, b: CaptureManifest) {
  return a.id === b.id && a.scope === b.scope && a.size === b.size && a.count === b.count && a.digest === b.digest;
}

/** One bounded staging buffer per serialized archive Worker, never persisted as an incomplete frame. */
export class CaptureReceiver {
  private staged?: { manifest: CaptureManifest; buffer: Uint8Array; next: number; expires: number };

  clear() { this.staged = undefined; }

  async accept({ manifest, index, bytes, digest }: CapturePart) {
    const { size, count } = manifest;
    const offset = index * CAPTURE_PART_BYTES;
    if (!Number.isSafeInteger(size) || size < 1 || size > maxPayload || count !== Math.ceil(size / CAPTURE_PART_BYTES)
      || typeof manifest.scope !== 'string' || manifest.scope.length > 1024 || !/^[a-f0-9-]{36}$/.test(manifest.id)
      || !/^[a-f0-9]{64}$/.test(manifest.digest)
      || !Number.isSafeInteger(index) || index < 0 || index >= count || !(bytes instanceof Uint8Array)
      || bytes.length !== Math.min(CAPTURE_PART_BYTES, size - offset) || await playtestDigest(bytes) !== digest)
      throw Error('Invalid capture chunk');
    if (this.staged && performance.now() >= this.staged.expires) this.clear();
    if (!index && !this.staged) this.staged = {
      manifest: { ...manifest }, buffer: new Uint8Array(size), next: 0, expires: performance.now() + transferTimeout,
    };
    const staged = this.staged;
    if (!staged || staged.next !== index || !matches(staged.manifest, manifest))
      throw Error('Missing or out-of-order capture chunk');
    staged.buffer.set(bytes, offset);
    staged.next++;
  }

  cancel(id: string) {
    if (this.staged?.manifest.id === id) this.clear();
  }

  async consume(manifest: CaptureManifest, scope: string) {
    const staged = this.staged;
    if (!staged || !matches(staged.manifest, manifest) || manifest.scope !== scope)
      throw Error('Capture transfer identity changed');
    this.clear();
    if (performance.now() >= staged.expires || staged.next !== manifest.count || await playtestDigest(staged.buffer) !== manifest.digest)
      throw Error('Incomplete or damaged capture payload');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(staged.buffer)) as unknown;
  }
}
