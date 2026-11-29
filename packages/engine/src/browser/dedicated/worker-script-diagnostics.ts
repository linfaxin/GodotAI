import type {WorkerRunIdentity} from './worker-protocol.js';

export const SCRIPT_DIAGNOSTICS_VERSION = 1;
const MAX_RECORDS = 200;
const MAX_BYTES = 256 * 1024;
const MAX_SENDS_PER_TURN = 16;
const MAX_MESSAGE_BYTES = 1024;
const MAX_STACK_BYTES = 4096;
const encoder = new TextEncoder();
const textBuffer = new Uint8Array(MAX_STACK_BYTES);

function truncateUtf8(text: string, maxBytes: number): string {
  const {read} = encoder.encodeInto(text, textBuffer.subarray(0, maxBytes));
  return text.slice(0, read);
}

export interface RuntimeScriptDiagnostic {
  sequence: number;
  message: string;
  stack?: string;
  filename?: string;
  line?: number;
  column?: number;
}

export interface RuntimeScriptDiagnostics {
  run: WorkerRunIdentity;
  releaseId: string;
  capture: 'starting' | 'open' | 'sealed' | 'interrupted';
  entries: RuntimeScriptDiagnostic[];
  accepted: number;
  omitted: number;
  truncated: number;
}

export function readScriptDiagnostic(value: unknown): RuntimeScriptDiagnostic | undefined {
  if (!value || typeof value !== 'object') return;
  const {sequence, message, stack, filename, line, column} = value as RuntimeScriptDiagnostic;
  if (!Number.isSafeInteger(sequence) || sequence < 1 ||
      typeof message !== 'string' || !message || encoder.encode(message).byteLength > MAX_MESSAGE_BYTES ||
      (stack !== undefined && (typeof stack !== 'string' || encoder.encode(stack).byteLength > MAX_STACK_BYTES)) ||
      (filename !== undefined && (typeof filename !== 'string' || filename.length > 256 ||
        !/^res:\/\/(?:[^/\\:\x00-\x1f]+\/)*[^/\\:\x00-\x1f]+\.(?:ts|tsx|js|jsx)$/u.test(filename) ||
        filename.startsWith('res://.godot/') ||
        filename.slice(6).split('/').some(part => part === '..' || part === '.'))) ||
      (line !== undefined && (!filename || !Number.isSafeInteger(line) || line < 1)) ||
      (column !== undefined && (line === undefined || !Number.isSafeInteger(column) || column < 1))) return;
  return {sequence, message, ...(stack ? {stack} : {}), ...(filename ? {filename} : {}),
    ...(line === undefined ? {} : {line}), ...(column === undefined ? {} : {column})};
}

export type ScriptDiagnosticWatermark = {accepted: number; omitted: number};

export function isScriptDiagnosticWatermark(value: unknown): value is ScriptDiagnosticWatermark {
  if (!value || typeof value !== 'object') return false;
  const {accepted, omitted} = value as ScriptDiagnosticWatermark;
  return Number.isSafeInteger(accepted) && accepted >= 0 && Number.isSafeInteger(omitted) && omitted >= 0;
}

export function createScriptDiagnosticSender(publish: (entry: RuntimeScriptDiagnostic, omitted: number) => void) {
  type Pending = Omit<RuntimeScriptDiagnostic, 'sequence'>;
  let accepted = 0, omitted = 0, sentThisTurn = 0;
  let latest: Pending | undefined;

  function send(fields: Pending) {
    const message = truncateUtf8(fields.message, MAX_MESSAGE_BYTES);
    const stack = fields.stack === undefined ? undefined : truncateUtf8(fields.stack, MAX_STACK_BYTES);
    const sequence = accepted + 1;
    const entry = readScriptDiagnostic({...fields, message, stack, sequence}) ??
      readScriptDiagnostic({message, stack, sequence});
    if (!entry) { omitted++; return; }
    try {
      publish(entry, omitted);
      accepted++;
    } catch {
      omitted++;
    }
  }

  function flush() {
    const pending = latest;
    latest = undefined;
    sentThisTurn = 0;
    if (pending) send(pending);
  }

  return {
    offer(fields: Pending) {
      if (sentThisTurn === 0) queueMicrotask(flush);
      // Leave the final slot for the latest error in a noisy engine callback.
      if (sentThisTurn < MAX_SENDS_PER_TURN - 1) {
        sentThisTurn++;
        send(fields);
      } else {
        if (latest) omitted++;
        latest = fields;
      }
    },
    finish(): ScriptDiagnosticWatermark {
      flush();
      return {accepted, omitted};
    },
  };
}

export class ScriptDiagnosticBuffer {
  private entries: {entry: RuntimeScriptDiagnostic; bytes: number}[] = [];
  private bytes = 0;
  private accepted = 0;
  private omitted = 0;
  private capture: RuntimeScriptDiagnostics['capture'] = 'starting';

  open() { this.capture = 'open'; }

  accept(entry: RuntimeScriptDiagnostic, omitted: number) {
    if (this.capture !== 'open' || entry.sequence !== this.accepted + 1 || omitted < this.omitted) return;
    const bytes = encoder.encode(JSON.stringify(entry)).byteLength;
    while (this.entries.length >= MAX_RECORDS || this.bytes + bytes > MAX_BYTES)
      this.bytes -= this.entries.shift()!.bytes;
    this.entries.push({entry, bytes});
    this.bytes += bytes;
    this.accepted++;
    this.omitted = omitted;
  }

  seal({accepted, omitted}: ScriptDiagnosticWatermark) {
    if (this.capture !== 'open' || accepted !== this.accepted || omitted < this.omitted) return;
    this.capture = 'sealed';
    this.omitted = omitted;
  }

  interrupt() { if (this.capture !== 'sealed') this.capture = 'interrupted'; }

  read(run: WorkerRunIdentity, releaseId: string, limit: number, includeStack: boolean): RuntimeScriptDiagnostics {
    const entries = this.entries.slice(-limit).reverse().map(({entry: {stack, ...entry}}) =>
      includeStack && stack !== undefined ? {...entry, stack} : entry);
    return {run: {...run}, releaseId, capture: this.capture, entries, accepted: this.accepted,
      omitted: this.omitted + this.accepted - this.entries.length,
      truncated: this.entries.length - entries.length};
  }
}
