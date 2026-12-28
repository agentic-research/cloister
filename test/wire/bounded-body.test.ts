// SPDX-License-Identifier: AGPL-3.0-or-later
//
// src/wire/bounded-body.ts reads a request's body two ways: `boundedBody`
// holds it, up to a bound, and `readPast` holds none of it. A body here is a
// byte stream, as the one workerd gives a request that arrives is.

import { describe, expect, it } from "vitest";
import { boundedBody, readPast } from "../../src/wire/bounded-body.ts";

const bytesOf = (length: number) => new Uint8Array(length).fill(0x61);

function post(body: BodyInit | null, headers: Record<string, string> = {}): Request {
  return new Request("https://gateway.test/", { method: "POST", body, headers });
}

/**
 * A body sent as `chunks` in turn, with no length of its own, and with the
 * last chunk sent again forever when `endless`. It counts the chunks it was
 * asked for, and says whether it was read to its end.
 */
function streamed(chunks: Uint8Array[], endless = false) {
  const seen = { asked: 0, ended: false };
  const body = new ReadableStream({
    type: "bytes",
    pull(controller) {
      const chunk = chunks[seen.asked] ?? (endless ? chunks[chunks.length - 1] : undefined);
      if (chunk === undefined) {
        seen.ended = true;
        controller.close();
        controller.byobRequest?.respond(0);
        return;
      }
      seen.asked += 1;
      controller.enqueue(chunk.slice());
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
    // Nor does one that writes a number as RFC 9110 does not refuse a body
    // that fits.
    expect(await boundedBody(post(bytesOf(3), { "content-length": "1e9" }), 8))
      .toEqual({ kind: "read", bytes: bytesOf(3) });
  });

  it("stops reading a body that never ends once more than the bound has arrived, and leaves the rest unread", async () => {
    const { body, seen } = streamed([bytesOf(4)], true);
    expect(await boundedBody(post(body), 10)).toEqual({ kind: "tooLarge" });
    expect(seen.asked).toBe(3);
  });
});

describe("readPast", () => {
  const MIB = 1024 * 1024;

  it("reads a body to its end", async () => {
    const { body, seen } = streamed([bytesOf(3), bytesOf(100_000), bytesOf(5)]);
    await readPast(post(body));
    expect(seen).toEqual({ asked: 3, ended: true });
  });

  it("reads what a bound left of one", async () => {
    const { body, seen } = streamed([bytesOf(6), bytesOf(6), bytesOf(6), bytesOf(6)]);
    const request = post(body);
    expect(await boundedBody(request, 8)).toEqual({ kind: "tooLarge" });
    expect(seen).toEqual({ asked: 2, ended: false });
    await readPast(request);
    expect(seen).toEqual({ asked: 4, ended: true });
  });

  it("has nothing to read where there is no body, or the whole of one was read", async () => {
    await readPast(post(null));
    const request = post(bytesOf(8));
    expect(await boundedBody(request, 8)).toMatchObject({ kind: "read" });
    await readPast(request);
  });

  it("stops at 256 MiB of a body that never ends", async () => {
    const { body, seen } = streamed([bytesOf(MIB)], true);
    await readPast(post(body));
    expect(seen).toEqual({ asked: 257, ended: false });
  });

  it("leaves a body that declares more than 256 MiB, and reads one that declares as much", async () => {
    for (const [length, asked] of [[256 * MIB + 1, 0], [256 * MIB, 1]]) {
      const { body, seen } = streamed([bytesOf(3)]);
      await readPast(post(body, { "content-length": String(length) }));
      expect(seen.asked, String(length)).toBe(asked);
    }
  });

  it("leaves a body whose sender waits to hear, and reads the rest of one that has begun", async () => {
    const waiting = streamed([bytesOf(6), bytesOf(6), bytesOf(6)]);
    const request = post(waiting.body, { expect: "100-continue" });
    await readPast(request);
    expect(waiting.seen).toEqual({ asked: 0, ended: false });

    expect(await boundedBody(request, 8)).toEqual({ kind: "tooLarge" });
    await readPast(request);
    expect(waiting.seen).toEqual({ asked: 3, ended: true });
  });

  it("ends when the sender leaves before the end", async () => {
    let asked = 0;
    const body = new ReadableStream({
      type: "bytes",
      pull(controller) {
        asked += 1;
        if (asked === 1) controller.enqueue(bytesOf(3));
        else controller.error(new Error("Network connection lost."));
      },
    });
    await readPast(post(body));
    expect(asked).toBe(2);
  });
});
