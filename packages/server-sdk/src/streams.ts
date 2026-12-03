/**
 * Reads a body stream into memory, stopping as soon as it exceeds `maxBytes`. Returns
 * `undefined` when the limit is exceeded (the stream is cancelled). Never buffers more than
 * `maxBytes` plus one chunk.
 */
export async function readLimited(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Uint8Array | undefined> {
  if (!stream) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  // Leaving a `for await` early (return or throw) cancels the stream.
  for await (const chunk of stream) {
    total += chunk.byteLength;
    if (total > maxBytes) return undefined;
    chunks.push(chunk);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/** `true` if a `content-length` header value declares more than `maxBytes`. */
export function declaresMoreThan(contentLength: string | null, maxBytes: number): boolean {
  if (contentLength === null) return false;
  const declared = Number(contentLength);
  return Number.isFinite(declared) && declared > maxBytes;
}
