// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `boundedBody` (src/wire/bounded-body.ts) reads a request's body up to a
// bound. A lease-gated route reads its body before the lease is checked, so
// the bound is what any caller can make the route hold.

import { describe, expect, it } from "vitest";
import { boundedBody } from "../../src/wire/bounded-body.ts";

const bytesOf = (length: number) => new Uint8Array(length).fill(0x61);

function post(body: BodyInit | null, headers: Record<string, string> = {}): Request {
  return new Request("https://gateway.test/", { method: "POST", body, headers });
}

/**
 * A body sent as `chunks` in turn, with no length of its own, and with the
 * last chunk sent again forever when `endless`. It records whether the reader
 * cancelled it.
 */
function streamed(chunks: Uint8Array[], endless = false) {
  const seen = { cancelled: false };
  let next = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (next < chunks.length) controller.enqueue(chunks[next++]!);
      else if (endless) controller.enqueue(chunks[chunks.length - 1]!.slice());
      else controller.close();
    },
    cancel() {
      seen.cancelled = true;
    },
  });
  return { body, seen };
}

describe("boundedBody", () => {
  it("reads a body of the bound whole", async () => {
    const sent = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(await boundedBody(post(sent), 8)).toEqual({ kind: "read", bytes: sent });
  });

  it("reads a body sent in chunks with no length declared, in order", async () => {
    const { body } = streamed([Uint8Array.from([1, 2, 3]), Uint8Array.from([4, 5])]);
    const read = await boundedBody(post(body), 8);
    expect(read).toEqual({ kind: "read", bytes: Uint8Array.from([1, 2, 3, 4, 5]) });
  });

  it("reads a request with no body as no bytes", async () => {
    expect(await boundedBody(post(null), 8)).toEqual({ kind: "read", bytes: new Uint8Array(0) });
  });

  it("refuses a body one byte past the bound", async () => {
    expect(await boundedBody(post(bytesOf(9)), 8)).toEqual({ kind: "tooLarge" });
  });

  it("refuses a Content-Length that declares more than the bound before reading a byte", async () => {
    const request = post(bytesOf(3), { "content-length": "9" });
    expect(await boundedBody(request, 8)).toEqual({ kind: "tooLarge" });
    expect(request.bodyUsed).toBe(false);
  });

  it("reads a Content-Length written with leading zeros, which RFC 9110 allows", async () => {
    const request = post(bytesOf(3), { "content-length": "0009" });
    expect(await boundedBody(request, 8)).toEqual({ kind: "tooLarge" });
    expect(request.bodyUsed).toBe(false);
  });

  it("refuses a Content-Length past the largest safe integer before reading a byte", async () => {
    const request = post(bytesOf(3), { "content-length": "9".repeat(400) });
    expect(await boundedBody(request, Number.MAX_SAFE_INTEGER)).toEqual({ kind: "tooLarge" });
    expect(request.bodyUsed).toBe(false);
  });

  it("counts the bytes that arrive, whatever a Content-Length declares", async () => {
    // A field RFC 9110 does not write declares nothing, and one that declares
    // less than arrives does not stop the count.
    for (const field of ["abc", "-1", "8, 8", "4"]) {
      const { body } = streamed([bytesOf(6), bytesOf(6)]);
      expect(await boundedBody(post(body, { "content-length": field }), 8), field)
        .toEqual({ kind: "tooLarge" });
    }
  });

  it("stops reading a body that never ends once more than the bound has arrived, and cancels it", async () => {
    const { body, seen } = streamed([bytesOf(4)], true);
    expect(await boundedBody(post(body), 10)).toEqual({ kind: "tooLarge" });
    expect(seen.cancelled).toBe(true);
  });
});
