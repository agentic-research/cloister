// SPDX-License-Identifier: AGPL-3.0-or-later
//
// bounded-body — what a request sends after its head: held, up to a bound, or
// read past. A lease signs a body's bytes as they arrived (interlace-spec
// 0.1.0 §3.2), so the lease gate holds the whole of one to check it
// (`verifyAndUpsertLease`, src/routes/lease-middleware.ts), and what it can
// be made to hold is bounded here, as the MCP TypeScript SDK bounds what its
// transport reads (`readRequestBody`, `server/requestBody.js`).

/** What reading a request's body up to a bound gave. */
export type BoundedBody =
  | { readonly kind: "read"; readonly bytes: Uint8Array }
  | { readonly kind: "tooLarge" };

/**
 * The most of a body read at once. workerd gives a reader that brings no
 * buffer 4 KiB at a time, and holding a body so took it nearly three times the
 * CPU (measured on 200 MiB, 2026-12-28).
 */
const READ_SIZE = 64 * 1024;

/**
 * The most of a body that is read past: the registry's default bound on a
 * blob, so a push its route would take is read past whole. It ends the reading
 * of a body that does not end.
 */
const MAX_PASSED_OVER_BYTES = 256 * 1024 * 1024;

/**
 * The body of `request`, when it holds at most `maxBytes`, a safe integer, or
 * `Infinity` for a route with no bound. A `Content-Length` that declares more
 * is refused before a byte is read. Otherwise the bytes are counted as they
 * arrive, whatever a `Content-Length` declares, and the read stops once more
 * than `maxBytes` have, so no more is held than the bound; what is left is for
 * `readPast`. A request with no body reads as no bytes, and a stream that fails
 * fails the read.
 */
export async function boundedBody(request: Request, maxBytes: number): Promise<BoundedBody> {
  if (declaresMore(request, maxBytes)) return { kind: "tooLarge" };
  if (request.body === null) return { kind: "read", bytes: new Uint8Array(0) };
  const chunks: Uint8Array[] = [];
  let received = 0;
  for await (const chunk of chunksOf(request.body)) {
    received += chunk.byteLength;
    if (received > maxBytes) return { kind: "tooLarge" };
    chunks.push(chunk.slice());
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
 * Reads past what `request` still sends, and holds none of it, so that its
 * sender reads the answer. An answer written while a client is still sending
 * may never reach it: workerd closes the connection with the rest unread, and
 * Node's and Go's clients report the reset in place of the answer (measured
 * 2026-12-28).
 *
 * Two bodies are left where they are. One is of a request that names an
 * expectation and has sent nothing yet: its sender waits to hear before it
 * sends (RFC 9110 §10.1.1), and the answer is what it hears. The other holds
 * more than `MAX_PASSED_OVER_BYTES`, and is left at once where its
 * `Content-Length` says so, as Go's server leaves one over its own bound
 * (`maxPostHandlerReadBytes`, net/http).
 */
export async function readPast(request: Request): Promise<void> {
  if (request.body === null) return;
  if (request.headers.has("expect") && !request.bodyUsed) return;
  if (declaresMore(request, MAX_PASSED_OVER_BYTES)) return;
  let passed = 0;
  try {
    for await (const chunk of chunksOf(request.body)) {
      passed += chunk.byteLength;
      if (passed > MAX_PASSED_OVER_BYTES) return;
    }
  } catch {
    // lint-allow-silent: the sender left before it had sent its body, so the answer reaches no one.
  }
}

/**
 * The bytes of `body` in the pieces they are read in, each good until the next
 * is asked for: they are read into one buffer. A reader that stops before the
 * end leaves the rest for another.
 */
async function* chunksOf(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array, void, undefined> {
  const reader = body.getReader({ mode: "byob" });
  try {
    let into = new Uint8Array(READ_SIZE);
    for (;;) {
      const { done, value } = await reader.read(into);
      if (done) return;
      yield value;
      into = new Uint8Array(value.buffer);
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Whether `request`'s `Content-Length` declares more than `maxBytes`. RFC 9110
 * §8.6 writes the field as `1*DIGIT`, leading zeros allowed; a field written
 * otherwise declares nothing here, and the bytes that arrive are counted all
 * the same. A length up to `Number.MAX_SAFE_INTEGER` reads as itself, and one
 * past it as a number no smaller than 2^53, which is more than any safe bound,
 * so the comparison is exact.
 */
function declaresMore(request: Request, maxBytes: number): boolean {
  const field = request.headers.get("content-length");
  return field !== null && /^[0-9]+$/.test(field) && Number(field) > maxBytes;
}
