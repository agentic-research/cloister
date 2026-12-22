// SPDX-License-Identifier: AGPL-3.0-or-later
//
// bounded-body — a request's body, read up to a bound. A lease-gated route
// reads its body before the lease is checked, because the lease signs the
// bytes as they arrived (interlace-spec 0.1.0 §3.2), so what any caller can
// make it hold is bounded here, as the MCP TypeScript SDK bounds what its
// transport reads (`readRequestBody`, `server/requestBody.js`).

/** What reading a request's body up to a bound gave. */
export type BoundedBody =
  | { readonly kind: "read"; readonly bytes: Uint8Array }
  | { readonly kind: "tooLarge" };

/**
 * The body of `request`, read once, when it holds at most `maxBytes`, a safe
 * integer. A `Content-Length` that declares more is refused before a byte is
 * read. Otherwise the bytes are counted as they arrive, whatever a
 * `Content-Length` declares, and once more than `maxBytes` have arrived the
 * read stops and the stream is cancelled, so no more is held than the bound
 * and the chunk that passed it. A request with no body reads as no bytes, and
 * a stream that fails fails the read.
 */
export async function boundedBody(request: Request, maxBytes: number): Promise<BoundedBody> {
  if (declaresMore(request.headers.get("content-length"), maxBytes)) return { kind: "tooLarge" };
  if (request.body === null) return { kind: "read", bytes: new Uint8Array(0) };
  const reader: ReadableStreamDefaultReader<Uint8Array> = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel();
      return { kind: "tooLarge" };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(received);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return { kind: "read", bytes };
}

/**
 * Whether a `Content-Length` field declares more than `maxBytes`. RFC 9110
 * §8.6 writes the field as `1*DIGIT`, leading zeros allowed; a field written
 * otherwise declares nothing here, and the bytes that arrive are counted all
 * the same. A length up to `Number.MAX_SAFE_INTEGER` reads as itself, and one
 * past it as a number no smaller than 2^53, which is more than any safe bound,
 * so the comparison is exact.
 */
function declaresMore(field: string | null, maxBytes: number): boolean {
  return field !== null && /^[0-9]+$/.test(field) && Number(field) > maxBytes;
}
