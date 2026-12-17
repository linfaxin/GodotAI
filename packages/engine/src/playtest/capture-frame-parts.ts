import { MAX_PLAYTEST_DATA_DEPTH, playtestBytes } from './playtest-data.js';

export const CAPTURE_PART_BYTES = 64 * 1024;
export const CAPTURE_FRAME_BYTES = 1024 * 1024;

export class CaptureCapacityError extends Error {}

/** Snapshot JSON in bounded pieces before queue admission, including long strings.
 * Keep exactly the data types and depth accepted by playtestJSON. */
export function splitCaptureFrame(frame: unknown, budget: number) {
  const pieces: string[] = [];
  let bytes = 0;
  let text = '';
  let pending = 0;
  function flush() {
    pieces.push(text);
    text = '';
    pending = 0;
  }
  function emit(token: string) {
    const size = playtestBytes(token);
    bytes += size;
    if (bytes > budget) throw new CaptureCapacityError('Capture frame exceeds staging budget');
    if (pending + size > CAPTURE_PART_BYTES) flush();
    text += token;
    pending += size;
  }
  function string(value: string) {
    emit('"');
    // Even escape-heavy strings produce at most 6 bytes per UTF-16 unit.
    for (let i = 0; i < value.length;) {
      let end = Math.min(i + 8192, value.length);
      if (end < value.length && value.charCodeAt(end - 1) >= 0xd800 && value.charCodeAt(end - 1) <= 0xdbff) end--;
      emit(JSON.stringify(value.slice(i, end)).slice(1, -1));
      i = end;
    }
    emit('"');
  }
  function write(value: unknown, depth: number) {
    if (depth > MAX_PLAYTEST_DATA_DEPTH) throw Error('Playtest data nested too deeply');
    // A legal frame at maximum depth cannot travel inline inside an event.
    if (depth === MAX_PLAYTEST_DATA_DEPTH && !pieces.length) flush();
    if (typeof value === 'string') return string(value);
    if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value))
      return emit(JSON.stringify(value));
    if (Array.isArray(value)) {
      emit('[');
      for (let i = 0; i < value.length; i++) {
        if (i) emit(',');
        write(value[i], depth + 1);
      }
      return emit(']');
    }
    if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
      throw Error('Invalid playtest data');
    emit('{');
    let first = true;
    for (const key of Object.keys(value).sort()) {
      if (!first) emit(',');
      first = false;
      string(key);
      emit(':');
      write((value as Record<string, unknown>)[key], depth + 1);
    }
    emit('}');
  }
  write(frame, 0);
  pieces.push(text);
  return { pieces, bytes };
}

// The synchronous runtime binding caps an event at 256 KiB. It cannot await Web Crypto.
// Use an ordered checksum here, followed by full SHA-256 checks on the archive transport.
export function frameChecksum(parts: string[]) {
  let value = 2166136261;
  for (const part of parts) for (let i = 0; i < part.length; i++)
    value = Math.imul(value ^ part.charCodeAt(i), 16777619);
  return value >>> 0;
}

export class CaptureEventReceiver {
  private packet?: { owner: object; id: number; count: number; size: number; pieces: string[] };

  withdraw(owner: object) { if (this.packet?.owner === owner) this.packet = undefined; }

  accept(owner: object, part: Record<string, unknown>): boolean {
    const { id, count, index, text } = part;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || typeof count !== 'number'
      || !Number.isSafeInteger(count) || count < 2 || count > 128 || typeof text !== 'string') return false;
    const bytes = playtestBytes(text);
    if (!bytes || bytes > CAPTURE_PART_BYTES) return false;
    if (index === 0) this.packet = { owner, id, count, size: 0, pieces: [] };
    const packet = this.packet;
    if (!packet || packet.owner !== owner || packet.id !== id || packet.count !== count
      || packet.pieces.length !== index || packet.pieces.length === count || packet.size + bytes > CAPTURE_FRAME_BYTES)
      return false;
    packet.size += bytes;
    packet.pieces.push(text);
    return true;
  }

  takeParts(owner: object, id: unknown, checksum: unknown) {
    const packet = this.packet;
    this.packet = undefined;
    if (!packet || packet.owner !== owner || packet.id !== id || packet.pieces.length !== packet.count
      || frameChecksum(packet.pieces) !== checksum) return;
    return packet.pieces;
  }

  consumePayload(owner: object, id: unknown, checksum: unknown): unknown {
    const parts = this.takeParts(owner, id, checksum);
    if (!parts) return;
    try { return JSON.parse(parts.join('')); }
    catch { return; }
  }

  deliver(owner: object, event: Record<string, unknown>, send: (value: Record<string, unknown>) => void): boolean {
    if (event.kind === 'capture-fragment') return this.accept(owner, event);
    if (event.transferId === undefined) {
      send(event);
      return true;
    }
    const { transferId, transferField, transferChecksum, transferClock, ...fields } = event;
    const body = this.consumePayload(owner, transferId, transferChecksum);
    if (body === undefined || transferField !== 'frame' && transferField !== 'initial' || transferField in fields) return false;
    if (transferField === 'frame' && transferClock && typeof body === 'object' && body && 'clock' in body
      && body.clock && typeof body.clock === 'object') Object.assign(body.clock, transferClock);
    send({ ...fields, [transferField]: body });
    return true;
  }
}
