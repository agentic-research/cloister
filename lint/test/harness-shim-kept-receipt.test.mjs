// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The format a receipt is kept in (src/harness-shim/kept-receipt.ts): a line
// is a record when it is the text the writer writes for what it holds, and any
// other line is refused (ADR-0040, amended 2026-12-26).

import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import v8 from "node:v8";
import vm from "node:vm";

import { KEPT_RECEIPT_VERSION, keptLine, keptReceipts } from "../../src/harness-shim/kept-receipt.ts";
import { base64Encode } from "../../src/wire/base64.ts";

const utf8 = (/** @type {string} */ text) => new TextEncoder().encode(text);

/** What a shim keeps of one exchange, with `over` in place of its parts. */
function exchange(/** @type {Partial<import("../../src/harness-shim/kept-receipt.ts").KeptReceipt>} */ over = {}) {
  return {
    receipt: "cmVjZWlwdA",
    request: utf8('POST\nhttp://127.0.0.1:8787/mcp\n1798311115538\nbm9uY2U\n{"id":1}'),
    status: 200,
    headers: new Headers({ "content-type": "application/json", "content-length": "11" }),
    body: utf8('{"ok":true}'),
    key: new Uint8Array(32).fill(0xfb),
    arrivedMs: 1798311115547,
    ...over,
  };
}

/** Each line of a log whose bytes arrive as `parts`. */
async function linesOf(/** @type {Iterable<Uint8Array>} */ parts) {
  async function* arriving() {
    yield* parts;
  }
  const lines = [];
  for await (const line of keptReceipts(arriving())) lines.push(line);
  return lines;
}

/** What the one line `text` keeps. */
async function read(/** @type {string | Uint8Array} */ text) {
  const bytes = typeof text === "string" ? utf8(text) : text;
  const lines = await linesOf([bytes, utf8("\n")]);
  assert.deepEqual(lines.map(({ line }) => line), [1]);
  return lines[0].kept;
}

const NOT_JSON = { ok: false, reason: "it is not JSON text, as a record cut short is not" };
const NOT_A_RECORD = { ok: false, reason: `it is not a record as the shim writes one (${KEPT_RECEIPT_VERSION})` };

test("a line is written as the format has it, which a log kept by an earlier shim holds", () => {
  const headers = new Headers({ "content-type": "application/json", "content-length": "11", location: "/v2/a/blobs/uploads/1" });
  assert.equal(
    keptLine(exchange({ headers, key: new Uint8Array(32) })),
    '{"version":"cloister/kept-receipt/v1","receipt":"cmVjZWlwdA",' +
      '"request":"UE9TVApodHRwOi8vMTI3LjAuMC4xOjg3ODcvbWNwCjE3OTgzMTExMTU1MzgKYm05dVkyVQp7ImlkIjoxfQ==",' +
      '"status":200,"headers":{"content-length":"11","content-type":"application/json","location":"/v2/a/blobs/uploads/1"},' +
      `"body":"eyJvayI6dHJ1ZX0=","key":"${"A".repeat(43)}=","arrivedMs":1798311115547}`,
  );
});

test("a line is read back as the receipt and the exchange it was written from", async () => {
  const exchanges = [
    exchange(),
    exchange({ status: 204, headers: new Headers(), body: new Uint8Array(0) }),
    exchange({ body: Uint8Array.from({ length: 256 }, (_, i) => i), arrivedMs: 0 }),
    exchange({ headers: new Headers({ "content-language": "fr", etag: '"caf\u00e9"', link: "<a>; rel=\"next\"" }) }),
  ];
  for (const each of exchanges) {
    const line = keptLine(each);
    assert.equal(line.includes("\n"), false);
    const kept = await read(line);
    assert.ok(kept.ok, kept.ok ? "" : kept.reason);
    const { headers, ...rest } = kept.value;
    const { headers: written, ...wrote } = each;
    assert.deepEqual(rest, wrote);
    assert.deepEqual([...headers], [...written]);
  }
});

test("a record holds the headers the receipt commits to, and no other of the answer's", async () => {
  const headers = new Headers({ "content-type": "text/plain", date: "Sat, 26 Dec 2026 18:51:55 GMT", server: "gateway" });
  const kept = await read(keptLine(exchange({ headers })));
  assert.ok(kept.ok);
  assert.deepEqual([...kept.value.headers], [["content-type", "text/plain"]]);
});

/** The line of `exchange()`, whose text each case below is another of. */
const LINE = keptLine(exchange());

/** `LINE` with its one `from` written as `to`. */
function changed(/** @type {string} */ from, /** @type {string} */ to) {
  assert.equal(LINE.split(from).length, 2, `the line holds ${from} once`);
  return LINE.replace(from, () => to);
}

/** `LINE` as JSON, with `over` in place of its fields; one given as undefined is left out. */
const withFields = (/** @type {object} */ over) => JSON.stringify({ ...JSON.parse(LINE), ...over });

const KEY = base64Encode(exchange().key);

/** Where in `LINE` its receipt's text begins. */
const AT = LINE.indexOf(exchange().receipt);

/** @type {Array<[string, string | Uint8Array, object]>} */
const OTHER_TEXTS = [
  ["a line with nothing on it", "", NOT_JSON],
  ["a line cut short", LINE.slice(0, -1), NOT_JSON],
  ["a line cut short inside its first field", LINE.slice(0, 5), NOT_JSON],
  ["two records on one line", LINE + LINE, NOT_JSON],
  ["a byte order mark before it", `\ufeff${LINE}`, NOT_JSON],
  ["a byte in its receipt that is not UTF-8", new Uint8Array([...utf8(LINE.slice(0, AT)), 0xff, ...utf8(LINE.slice(AT))]), NOT_JSON],
  ["a character after it that is not whole", new Uint8Array([...utf8(LINE), 0xc3]), NOT_JSON],
  ["a carriage return after it", `${LINE}\r`, NOT_A_RECORD],
  ["a space before it", ` ${LINE}`, NOT_A_RECORD],
  ["a space between two fields", changed(',"status"', ', "status"'), NOT_A_RECORD],
  ["a field named twice", changed('"status":200', '"status":500,"status":200'), NOT_A_RECORD],
  ["two fields in the other order", changed(`"key":"${KEY}","arrivedMs":1798311115547`, `"arrivedMs":1798311115547,"key":"${KEY}"`), NOT_A_RECORD],
  ["a field the format does not have", withFields({ note: "seen" }), NOT_A_RECORD],
  ["another format's name", withFields({ version: "cloister/kept-receipt/v2" }), NOT_A_RECORD],
  ["no format's name", withFields({ version: undefined }), NOT_A_RECORD],
  ["a header the receipt does not commit to", changed('"headers":{', '"headers":{"date":"now",'), NOT_A_RECORD],
  ["a header's name in capitals", changed('"content-type"', '"Content-Type"'), NOT_A_RECORD],
  ["a header's name that is no name", changed('"content-type"', '"content type"'), NOT_A_RECORD],
  ["a header's value with a space after it", changed("application/json", "application/json "), NOT_A_RECORD],
  ["a header's value as a number", changed('"content-length":"11"', '"content-length":11'), NOT_A_RECORD],
  ["the headers as pairs", withFields({ headers: [["content-type", "application/json"]] }), NOT_A_RECORD],
  ["base64 without its padding", changed(KEY, KEY.slice(0, -1)), NOT_A_RECORD],
  ["base64 in the url alphabet", changed(KEY, KEY.replaceAll("+", "-").replaceAll("/", "_")), NOT_A_RECORD],
  ["base64 with a space in it", changed('"body":"', '"body":" '), NOT_A_RECORD],
  ["base64 whose last character sets bits past the last byte", changed("dHJ1ZX0=", "dHJ1ZX1="), NOT_A_RECORD],
  ["a body that is no base64", withFields({ body: "*" }), NOT_A_RECORD],
  ["a key that is not 32 bytes", withFields({ key: base64Encode(new Uint8Array(31)) }), NOT_A_RECORD],
  ["a number written with an exponent", changed('"status":200', '"status":2e2'), NOT_A_RECORD],
  ["a character written as an escape", changed("application/json", "\\u0061pplication/json"), NOT_A_RECORD],
  ["a status that is text", withFields({ status: "200" }), NOT_A_RECORD],
  ["a time that is null", withFields({ arrivedMs: null }), NOT_A_RECORD],
  ["headers that are null", withFields({ headers: null }), NOT_A_RECORD],
  ["no receipt", withFields({ receipt: undefined }), NOT_A_RECORD],
  ["no request", withFields({ request: undefined }), NOT_A_RECORD],
  ["no body", withFields({ body: undefined }), NOT_A_RECORD],
  ["no key", withFields({ key: undefined }), NOT_A_RECORD],
  ["JSON null", "null", NOT_A_RECORD],
  ["a JSON list", `[${LINE}]`, NOT_A_RECORD],
  ["a JSON string", '"receipt"', NOT_A_RECORD],
];

for (const [what, text, refusal] of OTHER_TEXTS) {
  test(`a line is no record when it is any other text: ${what}`, async () => {
    assert.deepEqual(await read(text), refusal);
  });
}

test("each line is read by its number, whatever parts the log arrives in, and the last with no line feed after it", async () => {
  // The one character a line holds of two bytes is in a header's value.
  const other = keptLine(exchange({ status: 201, headers: new Headers({ "content-type": "text/plain; title=\u00e9" }) }));
  const log = utf8(`${LINE}\n\n${other}\nnot a record\n${LINE}`);
  const whole = await linesOf([log]);
  assert.deepEqual(
    whole.map(({ line, kept }) => [line, kept.ok ? kept.value.status : kept.reason]),
    [[1, 200], [2, NOT_JSON.reason], [3, 201], [4, NOT_JSON.reason], [5, 200]],
  );
  for (const size of [1, 2, 3, 7, 64, LINE.length, LINE.length + 1]) {
    const parts = [];
    for (let at = 0; at < log.length; at += size) parts.push(log.subarray(at, at + size));
    assert.deepEqual(await linesOf(parts), whole, `in parts of ${size}`);
  }
});

test("a log with nothing in it has no line, and a line feed alone ends one", async () => {
  assert.deepEqual(await linesOf([]), []);
  assert.deepEqual(await linesOf([new Uint8Array(0)]), []);
  assert.deepEqual(await linesOf([utf8("\n")]), [{ line: 1, kept: NOT_JSON }]);
});

test("a line longer than a string can be is no record, none of it is held, and the lines after it are read", async () => {
  v8.setFlagsFromString("--expose-gc");
  const collectGarbage = vm.runInNewContext("gc");
  /** @type {WeakRef<ArrayBufferLike>} */
  let first;
  let held = true;
  // The first part's bytes are its own. Each after it is one part given over
  // and over, so the test holds no line of that length.
  const part = new Uint8Array(64 * 1024 * 1024).fill(0x61);
  /** @type {Array<() => Uint8Array>} */
  const parts = [
    () => {
      const bytes = utf8("a");
      first = new WeakRef(bytes.buffer);
      return bytes;
    },
    ...Array.from({ length: 8 }, () => () => part),
    () => {
      collectGarbage();
      held = first.deref() !== undefined;
      return utf8(`\n${LINE}\n`);
    },
  ];
  // Not a generator, whose frame may keep a part it gave.
  const arriving = {
    [Symbol.asyncIterator]: () => ({
      async next() {
        // What a WeakRef names is kept until the task that asked for it ends.
        await setImmediate();
        const next = parts.shift();
        return next === undefined ? { done: /** @type {const} */ (true), value: undefined } : { done: false, value: next() };
      },
    }),
  };
  const lines = [];
  for await (const line of keptReceipts(arriving)) lines.push(line);
  assert.deepEqual(lines[0], { line: 1, kept: { ok: false, reason: "it is longer than any the shim writes" } });
  assert.equal(lines.length, 2);
  assert.ok(lines[1].kept.ok);
  assert.equal(held, false, "the reader let go of what it read of the line");
});
