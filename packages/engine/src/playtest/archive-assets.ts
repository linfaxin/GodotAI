/** The digest and size always describe the decoded bytes, including cache references. */
export interface PlaytestEngineCache {
  get(sha256: string, size: number): Promise<Uint8Array>;
  put(sha256: string, bytes: Uint8Array): Promise<void>;
}

export async function encodeAsset(bytes: Uint8Array) {
  // Skip tiny receipts. Already compressed media may also be smaller as-is.
  if (bytes.length >= 256) {
    const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('deflate'));
    const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
    if (compressed.length < bytes.length) return { encoding: 'zlib', bytes: compressed };
  }
  return { encoding: 'raw', bytes };
}

export async function inflateAsset(bytes: Uint8Array, size: number) {
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('deflate'));
  const reader = stream.getReader();
  const output = new Uint8Array(size);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > size - offset) throw Error('Asset exceeds decoded size');
      output.set(value, offset);
      offset += value.length;
    }
    if (offset !== size) throw Error('Truncated asset');
    return output;
  } finally {
    await reader.cancel().catch(() => {});
  }
}
