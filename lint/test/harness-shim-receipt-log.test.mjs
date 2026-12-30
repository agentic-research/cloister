// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The harness shim keeps each receipt it verifies (RECEIPTS.md §2.5, §2.6),
// with what an auditor checks it against at any later time (§2.2.2): the
// request its lease signed, as those canonical bytes, and the answer's status,
// the headers the receipt commits to and its body, as they arrived. Each
// record is a line of the file `HARNESS_SHIM_RECEIPT_LOG` names, written and
// synced before the answer is relayed, so an answer whose record cannot be
// written is answered 500 with no byte of it relayed. A refused receipt, an
// answer that owes none and the vault's answers keep nothing (ADR-0040,
// amended 2026-12-24).
//
// The log is checked as an auditor checks one, by the check `cloister receipts
// verify` makes (cli/lib/harness/receipt-audit.mjs). What a line of it must be
// is held in harness-shim-kept-receipt.test.mjs.
//
// node:test, NOT vitest: the shim is a host-side Node program, and the worker
// tests run inside workerd, where `node:http.createServer` throws.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { Server } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { auditReceipts, pinnedActor } from "../../cli/lib/harness/receipt-audit.mjs";
import { createShimServer, HARNESS_SURFACES, startShim } from "../../src/harness-shim/index.ts";
import { keptLine, keptReceipts } from "../../src/harness-shim/kept-receipt.ts";
import { openReceiptLog } from "../../src/harness-shim/receipt-log.ts";
import { base64Encode } from "../../src/wire/base64.ts";
import { readCanonicalRequest } from "../../src/wire/lease-envelope.ts";
import { committedHeaders, INTERLACE_RECEIPT_HEADER } from "../../src/wire/receipts.ts";
import { closed, listening, runIdentity } from "./fixtures/harness-shim.mjs";
import { pinOf, receiptKey, receiptingGateway } from "./fixtures/receipting-gateway.mjs";

/** A directory of the test's own, removed after it. */
function logDirectory(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "shim-receipt-log-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const utf8 = (/** @type {string} */ text) => new TextEncoder().encode(text);

/** What the receipt log at `path` holds. */
const textOf = (/** @type {string} */ path) => fs.readFileSync(path, "utf8");

/** What the harness sends, and what the edge answers with: a JSON-RPC request and result. */
const REQUEST = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';
const RESULT = '{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}';

/** The edge's answer, with the status a request asks for in `x-answer-status` (200 when it names none). */
function answered(/** @type {{ headers: import("node:http").IncomingHttpHeaders }} */ request) {
  const status = Number(request.headers["x-answer-status"] ?? "200");
  return new Response(status === 204 ? null : RESULT, { status, headers: { "content-type": "application/json" } });
}

/** The signed answer, without its receipt when the request asks for none in `x-without-receipt`. */
function sent(/** @type {Response} */ signed, /** @type {{ headers: import("node:http").IncomingHttpHeaders }} */ request) {
  if (request.headers["x-without-receipt"] === undefined) return signed;
  const headers = new Headers(signed.headers);
  headers.delete(INTERLACE_RECEIPT_HEADER);
  return new Response(signed.body, { status: signed.status, headers });
}

/**
 * The stand-in gateway, signing with a key made here, and a shim before it
 * that holds receipts to that key and keeps them in `receiptLog`. What the
 * shim says on stderr is recorded, and what the gateway signed is.
 *
 * @param {import("node:test").TestContext} t
 * @param {import("../../src/harness-shim/receipt-log.ts").ReceiptLog} receiptLog
 */
async function shimBeforeGateway(t, receiptLog) {
  const key = await receiptKey();
  /** @type {Response[]} */
  const signed = [];
  const { server: gateway, arrived } = receiptingGateway({
    key,
    answer: answered,
    sent: (answer, request) => {
      signed.push(answer.clone());
      return sent(answer, request);
    },
  });
  const gatewayOrigin = `http://127.0.0.1:${await listening(gateway)}`;
  const { identity } = await runIdentity();
  const shim = createShimServer(
    { port: 0, cloisterBaseUrl: gatewayOrigin, surfaces: HARNESS_SURFACES, preserveAuth: false, receipts: pinOf(key), receiptLog },
    () => identity,
  );
  const shimPort = await listening(shim);
  t.after(async () => {
    await closed(shim);
    await closed(gateway);
  });
  /** @type {string[]} */
  const said = [];
  t.mock.method(console, "error", (/** @type {string} */ line) => said.push(line));
  /**
   * @param {string} path
   * @param {Record<string, string>} [headers]
   */
  async function send(path, headers = {}) {
    const res = await fetch(`http://127.0.0.1:${shimPort}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: REQUEST,
      // A deadline, so a shim that never answers fails here rather than hangs.
      signal: AbortSignal.timeout(5_000),
    });
    return { status: res.status, headers: res.headers, body: new Uint8Array(await res.arrayBuffer()) };
  }
  return { send, said, arrived, signed, key, gatewayOrigin };
}

/** The file system, with each write answered by `error`, which carries the system's code. */
function writesFailWith(code) {
  return {
    ...fs,
    write: (_fd, _buffer, _offset, _length, _position, callback) =>
      callback(Object.assign(new Error(`a write failed with ${code}`), { code }), 0),
  };
}

// ── kept ─────────────────────────────────────────────────────────────────

test("each 2xx whose receipt verifies is kept, with what an auditor checks it against, and relayed", async (t) => {
  const path = join(logDirectory(t), "receipts.jsonl");
  const { send, said, signed, key, gatewayOrigin } = await shimBeforeGateway(t, openReceiptLog(path));
  const before = Date.now();
  const answers = [await send("/mcp"), await send("/mcp", { "x-answer-status": "204" })];
  const after = Date.now();
  assert.deepEqual(answers.map((a) => a.status), [200, 204]);
  assert.deepEqual(said, []);

  assert.ok(textOf(path).endsWith("\n"), "the log's last line is ended");
  const kept = [];
  for await (const each of keptReceipts(fs.createReadStream(path))) {
    assert.ok(each.kept.ok, each.kept.ok ? "" : `line ${each.line}: ${each.kept.reason}`);
    kept.push(each.kept.value);
  }
  assert.equal(kept.length, 2);
  for (const [i, record] of kept.entries()) {
    // The receipt the harness was sent with the answer, and the answer as it arrived.
    assert.equal(record.receipt, answers[i].headers.get(INTERLACE_RECEIPT_HEADER));
    assert.equal(record.status, answers[i].status);
    assert.deepEqual(record.body, answers[i].body);
    assert.deepEqual(Object.fromEntries(record.headers), committedHeaders(signed[i].headers));
    assert.deepEqual(record.key, pinOf(key).key);
    assert.ok(record.arrivedMs >= before && record.arrivedMs <= after, `${record.arrivedMs} in [${before}, ${after}]`);
    // The request, as the lease signed it.
    const request = readCanonicalRequest(record.request);
    assert.ok(request !== null);
    assert.equal(request.method, "POST");
    assert.equal(request.url, `${gatewayOrigin}/mcp`);
    assert.deepEqual(request.body, utf8(REQUEST));
  }
  assert.equal(kept[1].body.length, 0);
  // An auditor's check, at any later time (§2.2.2).
  const { verified, refused } = await auditReceipts(fs.createReadStream(path), pinnedActor(pinOf(key)));
  assert.deepEqual(refused, []);
  assert.deepEqual(verified.map(({ line, status }) => [line, status]), [[1, 200], [2, 204]]);
  // Made when there was none, the file is its owner's alone.
  assert.equal(fs.statSync(path).mode & 0o777, 0o600);
});

test("nothing is kept of an answer that owes no receipt, one whose receipt is refused, or the vault's", async (t) => {
  const path = join(logDirectory(t), "receipts.jsonl");
  const { send, said } = await shimBeforeGateway(t, openReceiptLog(path));
  assert.equal((await send("/mcp", { "x-answer-status": "404" })).status, 404);
  assert.equal((await send("/mcp", { "x-without-receipt": "1" })).status, 502);
  assert.equal((await send("/vault/proxy/upstream/v1/messages")).status, 200);
  assert.deepEqual(said, ["harness-shim: the gateway's 200 answer on /mcp is refused: the answer carries no receipt"]);
  assert.equal(textOf(path), "");
});

// ── not kept ─────────────────────────────────────────────────────────────

test("an answer whose receipt cannot be kept is answered 500, with no byte of it relayed, and so is each after it", async (t) => {
  const path = join(logDirectory(t), "receipts.jsonl");
  const { send, said, arrived } = await shimBeforeGateway(t, openReceiptLog(path, writesFailWith("ENOSPC")));
  const answers = [await send("/mcp"), await send("/mcp")];
  for (const answer of answers) {
    assert.equal(answer.status, 500);
    assert.equal(answer.headers.get("content-type"), "application/json");
    assert.equal(answer.headers.get(INTERLACE_RECEIPT_HEADER), null);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(answer.body)), { error: "shim_receipt_not_kept" });
  }
  // The gateway answered both: what is withheld is its answer.
  assert.equal(arrived.length, 2);
  const notRelayed = "harness-shim: the gateway's 200 answer on /mcp is not relayed: its receipt is not kept";
  assert.deepEqual(said, [
    `${notRelayed}: the record could not be written (ENOSPC)`,
    `${notRelayed}: the log stopped at an earlier record that could not be written (ENOSPC)`,
  ]);
  assert.equal(textOf(path), "");
});

// ── the log ──────────────────────────────────────────────────────────────

/** A receipt and its exchange, as the shim keeps one, told apart by `n`. */
function record(/** @type {number} */ n) {
  return {
    receipt: `receipt-${n}`,
    request: utf8(`request ${n}`),
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    body: utf8(`body ${n}`),
    key: new Uint8Array(32).fill(n),
    arrivedMs: n,
  };
}

/** The lines that keep each of `numbers`' records, each ended. */
const linesOf = (/** @type {number[]} */ ...numbers) => numbers.map((n) => `${keptLine(record(n))}\n`).join("");

test("records are written whole, a line each, in the order they are given, though the file system writes part of each at a time", async (t) => {
  const path = join(logDirectory(t), "receipts.jsonl");
  /** @type {number[]} */
  const lengths = [];
  const log = openReceiptLog(path, {
    ...fs,
    write: (fd, buffer, offset, length, position, callback) => {
      lengths.push(length);
      fs.write(fd, buffer, offset, Math.min(length, 7), position, callback);
    },
  });
  await Promise.all([log.keep(record(1)), log.keep(record(2)), log.keep(record(3))]);
  log.close();
  assert.equal(textOf(path), linesOf(1, 2, 3));
  assert.ok(lengths.length > 3, "each record took more than one write");
});

test("after a record cannot be written or synced, no later record is written", async (t) => {
  const dir = logDirectory(t);
  // A write that fails writes nothing.
  const written = join(dir, "write.jsonl");
  let failed = false;
  const once = openReceiptLog(written, {
    ...fs,
    write: (fd, buffer, offset, length, position, callback) => {
      if (failed) return fs.write(fd, buffer, offset, length, position, callback);
      failed = true;
      callback(Object.assign(new Error("a write failed"), { code: "ENOSPC" }), 0);
    },
  });
  await assert.rejects(once.keep(record(1)), { message: "the record could not be written (ENOSPC)" });
  await assert.rejects(once.keep(record(2)), {
    message: "the log stopped at an earlier record that could not be written (ENOSPC)",
  });
  once.close();
  assert.equal(textOf(written), "");
  // A write that says it wrote none of the record, and no more, has failed:
  // asked again, this file system would write it.
  const none = join(dir, "none.jsonl");
  let reported = false;
  const nothing = openReceiptLog(none, {
    ...fs,
    write: (fd, buffer, offset, length, position, callback) => {
      if (reported) return fs.write(fd, buffer, offset, length, position, callback);
      reported = true;
      callback(null, 0);
    },
  });
  await assert.rejects(nothing.keep(record(1)), { message: "the record could not be written (no system error code)" });
  await assert.rejects(nothing.keep(record(2)), {
    message: "the log stopped at an earlier record that could not be written (no system error code)",
  });
  nothing.close();
  assert.equal(textOf(none), "");
  // A record written and not synced stays, and nothing follows it.
  const synced = join(dir, "sync.jsonl");
  const unsynced = openReceiptLog(synced, {
    ...fs,
    fdatasync: (_fd, callback) => callback(Object.assign(new Error("a sync failed"), { code: "EIO" })),
  });
  await assert.rejects(unsynced.keep(record(1)), { message: "the record could not be written (EIO)" });
  await assert.rejects(unsynced.keep(record(2)), {
    message: "the log stopped at an earlier record that could not be written (EIO)",
  });
  unsynced.close();
  assert.equal(textOf(synced), linesOf(1));
});

test("a log that ends in part of a line is given the line's end, and the part stays as written", async (t) => {
  const dir = logDirectory(t);
  const cut = join(dir, "cut.jsonl");
  const part = linesOf(1).slice(0, 20);
  fs.writeFileSync(cut, part);
  const log = openReceiptLog(cut);
  await log.keep(record(2));
  log.close();
  assert.equal(textOf(cut), `${part}\n${linesOf(2)}`);
  // A log whose last line is ended is written after it, with no line between.
  const whole = join(dir, "whole.jsonl");
  fs.writeFileSync(whole, linesOf(1));
  const again = openReceiptLog(whole);
  await again.keep(record(2));
  again.close();
  assert.equal(textOf(whole), linesOf(1, 2));
});

test("a log is a regular file the shim can open to append to, and says why another is not, without its path", (t) => {
  const dir = logDirectory(t);
  for (const [path, message] of [
    ["/dev/null", "it is not a regular file"],
    [dir, "it cannot be opened to append to (EISDIR)"],
    [join(dir, "absent", "receipts.jsonl"), "it cannot be opened to append to (ENOENT)"],
  ]) {
    assert.throws(() => openReceiptLog(path), { name: "Error", message }, path);
  }
});

// ── the setting ──────────────────────────────────────────────────────────

const envOf = (settings) => (/** @type {string} */ name) => settings[name];

/**
 * Every setting a shim started by hand needs but its receipts': its
 * certificates come from a program it runs only when a request needs one, so
 * none is run here.
 */
const STARTS = {
  CLOISTER_BASE_URL: "http://127.0.0.1:9",
  HARNESS_SHIM_CERTIFICATE_COMMAND: "/nonexistent-cloister/bin/certificates",
};

test("the log is named by its absolute path, with the receipt key, and a shim that cannot keep receipts there listens nowhere", (t) => {
  const dir = logDirectory(t);
  /** @type {unknown[][]} */
  const asked = [];
  // Where it is asked to listen, read without binding a port a test does not own.
  t.mock.method(Server.prototype, "listen", function (/** @type {unknown[]} */ ...args) {
    asked.push(args.slice(0, 2));
    return this;
  });
  const KEY = { HARNESS_SHIM_RECEIPT_KEY: base64Encode(new Uint8Array(32).fill(1)) };
  const cannot = "HARNESS_SHIM_RECEIPT_LOG names no file the shim can keep receipts in";
  for (const [settings, message] of [
    [{ HARNESS_SHIM_RECEIPT_LOG: join(dir, "receipts.jsonl") },
      "HARNESS_SHIM_RECEIPT_LOG is set, and HARNESS_SHIM_RECEIPT_KEY, the key it goes with, is not"],
    // Relative to a directory the test's working directory does not hold, so a
    // shim that took it would make no file there.
    [{ ...KEY, HARNESS_SHIM_RECEIPT_LOG: join(basename(dir), "receipts.jsonl") },
      "HARNESS_SHIM_RECEIPT_LOG is not an absolute path"],
    [{ ...KEY, HARNESS_SHIM_RECEIPT_LOG: "/dev/null" }, `${cannot}: it is not a regular file`],
    [{ ...KEY, HARNESS_SHIM_RECEIPT_LOG: dir }, `${cannot}: it cannot be opened to append to (EISDIR)`],
    [{ ...KEY, HARNESS_SHIM_RECEIPT_LOG: join(dir, "absent", "receipts.jsonl") },
      `${cannot}: it cannot be opened to append to (ENOENT)`],
  ]) {
    assert.throws(() => startShim(envOf({ ...STARTS, ...settings }), null), {
      name: "Error",
      message: `harness-shim: ${message}`,
    }, JSON.stringify(settings));
  }
  assert.deepEqual(asked, []);
  // Named, the file is made as the shim starts, before it listens; empty, none is kept.
  const path = join(dir, "receipts.jsonl");
  startShim(envOf({ ...STARTS, ...KEY, HARNESS_SHIM_RECEIPT_LOG: path }), null);
  assert.equal(fs.statSync(path).size, 0);
  startShim(envOf({ ...STARTS, ...KEY, HARNESS_SHIM_RECEIPT_LOG: "" }), null);
  assert.deepEqual(asked, [[8799, "127.0.0.1"], [8799, "127.0.0.1"]]);
});
