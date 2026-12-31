// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `cloister receipts verify` (ADR-0040, amended 2026-12-26): the check of a
// receipt log by a key its auditor names, and what the command says of it.
//
// Every receipt here is signed by the gateway's own emitter, with a key made
// for the test. What a line must be to be read is held beside the shim
// (lint/test/harness-shim-kept-receipt.test.mjs). A log a shim kept is checked
// in receipt-wire.test.mjs, over answers `wrangler dev` served, in
// gen/test/emit-workerd-code.test.mjs, over the built gateway's, and in
// run-ends.test.mjs, by the command a run prints.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { main } from "../../commands/receipts.mjs";
import { auditReceipts, pinnedActor, publishedActor } from "../../lib/harness/receipt-audit.mjs";
import { fingerprintOf } from "../../../src/routes/actor-fingerprint.ts";
import { ReceiptAuditSchema } from "../../../src/generated/cli.zod.ts";
import { base64Decode, base64UrlDecode, base64UrlEncode } from "../../../src/wire/base64.ts";
import { canonicalRequestBytes, readCanonicalRequest } from "../../../src/wire/lease-envelope.ts";
import {
  decodeReceiptHeader,
  makeReceiptSignerFromKeypair,
  signCommitmentToHeader,
} from "../../../src/wire/receipts.ts";
import { canonicalCbor } from "../../../src/wire/receipts-cbor.ts";
import { pinOf, receiptKey } from "../../../lint/test/fixtures/receipting-gateway.mjs";
import { keptBy, logOf } from "../fixtures/kept-receipts.mjs";

const utf8 = (/** @type {string} */ text) => new TextEncoder().encode(text);

/** The audit of the log `text`, held to `actor`. */
function audit(/** @type {string} */ text, /** @type {import("../../lib/harness/receipt-audit.mjs").Actor} */ actor) {
  async function* arriving() {
    yield utf8(text);
  }
  return auditReceipts(arriving(), actor);
}

/** The reason each line of `text` is refused for, by its number. */
async function refusals(/** @type {string} */ text, /** @type {import("../../lib/harness/receipt-audit.mjs").Actor} */ actor) {
  const { verified, refused } = await audit(text, actor);
  assert.deepEqual(verified, []);
  return refused.map(({ reason }) => reason);
}

/** The commitment `kept`'s receipt holds. */
function commitmentOf(/** @type {import("../fixtures/kept-receipts.mjs").KeptReceipt} */ kept) {
  const decoded = decodeReceiptHeader(kept.receipt);
  assert.ok(decoded.ok);
  return decoded.value.commitment;
}

/** `kept`, with its commitment changed by `over` and signed again with `key`. */
async function signedAgain(
  /** @type {import("../fixtures/kept-receipts.mjs").KeptReceipt} */ kept,
  /** @type {{setting: string}} */ key,
  /** @type {Partial<import("../../../src/wire/receipts.ts").ReceiptCommitment>} */ over,
) {
  const signer = await makeReceiptSignerFromKeypair(base64Decode(key.setting));
  return { ...kept, receipt: (await signCommitmentToHeader({ ...commitmentOf(kept), ...over }, signer)).headerValue };
}

// ── what verifies ─────────────────────────────────────────────────────────

test("each receipt the actor signed verifies, and what it covers is said of its line", async () => {
  const key = await receiptKey();
  const before = Date.now();
  const kept = [
    await keptBy(key, { ts: before - 5_000 }),
    await keptBy(key, { method: "PUT", url: "http://127.0.0.1:8787/v2/a/blobs/uploads/1", answer: new Response(null, { status: 201 }) }),
    await keptBy(key, { answer: new Response(null, { status: 204 }) }),
  ];
  const { verified, refused } = await audit(logOf(...kept), pinnedActor(pinOf(key)));
  assert.deepEqual(refused, []);
  assert.deepEqual(
    verified.map(({ line, method, url, status, epoch }) => ({ line, method, url, status, epoch })),
    [
      { line: 1, method: "POST", url: "http://127.0.0.1:8787/mcp", status: 200, epoch: 1 },
      { line: 2, method: "PUT", url: "http://127.0.0.1:8787/v2/a/blobs/uploads/1", status: 201, epoch: 1 },
      { line: 3, method: "POST", url: "http://127.0.0.1:8787/mcp", status: 204, epoch: 1 },
    ],
  );
  assert.equal(verified[0].requestedMs, before - 5_000);
  for (const [i, { signedMs }] of verified.entries()) assert.equal(signedMs, commitmentOf(kept[i]).timestampMs);
  assert.ok(verified[0].signedMs >= before);
});

test("what a record says beside its receipt, its key and when its answer arrived, is not what the check rests on", async () => {
  const [key, other] = [await receiptKey(), await receiptKey()];
  const kept = { ...await keptBy(key), key: base64Decode(other.publicKey), arrivedMs: 0 };
  assert.equal((await audit(logOf(kept), pinnedActor(pinOf(key)))).verified.length, 1);
});

// ── what does not ─────────────────────────────────────────────────────────

test("a receipt is refused where the record is not of the exchange it covers", async () => {
  const key = await receiptKey();
  const actor = pinnedActor(pinOf(key));
  const kept = await keptBy(key);
  const request = readCanonicalRequest(kept.request);
  assert.ok(request !== null);
  const otherUrl = canonicalRequestBytes(request.method, "http://127.0.0.1:8787/other", request.tsText, request.nonce, request.body);
  const otherNonce = canonicalRequestBytes(request.method, request.url, request.tsText, new Uint8Array(16), request.body);
  const otherHeaders = new Headers(kept.headers);
  otherHeaders.set("content-type", "text/html");
  /** @type {Array<[string, object, string]>} */
  const cases = [
    ["another body", { body: utf8("other") }, "body_hash mismatch"],
    ["another status", { status: 201 }, "status 200 is not the response's status (201)"],
    ["another header", { headers: otherHeaders }, "headers_hash mismatch"],
    ["a request for another URL", { request: otherUrl }, "request_hash mismatch"],
    ["a request with another nonce", { request: otherNonce }, "nonce mismatch"],
    ["bytes that are no request", { request: utf8("POST") }, "request_canon is no request's canonical bytes (interlace-spec 0.1.0 §3.2)"],
    ["no receipt", { receipt: "" }, "decode: canonical CBOR decode failed: CBOR decode: unexpected end of input"],
  ];
  for (const [what, over, reason] of cases) {
    assert.deepEqual(await refusals(logOf({ ...kept, ...over }), actor), [reason], what);
  }
  const bytes = base64UrlDecode(kept.receipt);
  bytes[bytes.length - 1] ^= 1;
  assert.deepEqual(await refusals(logOf({ ...kept, receipt: base64UrlEncode(bytes) }), actor), ["Ed25519 verify failed"]);
});

test("a log another key signed is refused whole, and the key the shim held it to is named", async () => {
  const [key, other] = [await receiptKey(), await receiptKey()];
  const log = logOf(await keptBy(other), await keptBy(other, { env: { INTERLACE_ACTOR_FP: fingerprintOf(pinOf(key).actorFp) } }));
  const note = `(the shim held it to a key not named here: ${other.publicKey})`;
  assert.deepEqual(await refusals(log, pinnedActor(pinOf(key))), [`actor_fp mismatch ${note}`, `Ed25519 verify failed ${note}`]);
});

test("a receipt of an epoch the auditor holds no key for is refused, whichever keys it does hold", async () => {
  const key = await receiptKey();
  const kept = await keptBy(key, { env: { RECEIPT_EPOCH: "2" } });
  assert.deepEqual(await refusals(logOf(kept), pinnedActor(pinOf(key))), ["pubkey unavailable for epoch 2"]);
  assert.equal((await audit(logOf(kept), pinnedActor(pinOf(key, 2)))).verified.length, 1);
});

test("a line that is no record is refused among the ones that are, by its own number", async () => {
  const key = await receiptKey();
  const line = logOf(await keptBy(key));
  const { verified, refused } = await audit(`${line}\n${line}${line.slice(0, 40)}`, pinnedActor(pinOf(key)));
  const reason = "it is not JSON text, as a record cut short is not";
  assert.deepEqual(verified.map((receipt) => receipt.line), [1, 3]);
  assert.deepEqual(refused, [{ line: 2, reason }, { line: 4, reason }]);
});

// ── an actor by its index ─────────────────────────────────────────────────

/**
 * What an audit reads of a discovery index: the actor's fingerprint and its
 * epochs. A gateway's own is read in gen/test/emit-workerd-code.test.mjs.
 */
const indexOf = (/** @type {string} */ fingerprint, /** @type {object[]} */ epochs) => JSON.stringify({ actor: { fingerprint }, epochs });

/** An index's entry for the epoch `key` signs at. */
function entry(/** @type {number} */ epoch, /** @type {{publicKey: string}} */ key, /** @type {object} */ over = {}) {
  return { epoch, pubkey: base64UrlEncode(base64Decode(key.publicKey)), status: "active", issued_at_ms: 1, retired_at_ms: null, compromise_notice: null, ...over };
}

test("an index names the actor and each epoch's key, and a receipt is held to the key of its own epoch", async () => {
  const [first, second] = [await receiptKey(), await receiptKey()];
  const actor = fingerprintOf(pinOf(first).actorFp);
  const at = (/** @type {string} */ epoch) => ({ env: { RECEIPT_EPOCH: epoch, INTERLACE_ACTOR_FP: actor } });
  const log = logOf(await keptBy(first, at("1")), await keptBy(second, at("2")), await keptBy(first, at("2")), await keptBy(second, at("3")));
  const { verified, refused } = await audit(log, publishedActor(indexOf(actor, [entry(1, first), entry(2, second)])));
  assert.deepEqual(verified.map(({ line, epoch }) => [line, epoch]), [[1, 1], [2, 2]]);
  assert.deepEqual(refused, [
    { line: 3, reason: "Ed25519 verify failed" },
    { line: 4, reason: "pubkey unavailable for epoch 3" },
  ]);
});

test("no receipt is vouched for under an epoch whose key the index says leaked, and the others' are", async () => {
  const [first, second] = [await receiptKey(), await receiptKey()];
  const actor = fingerprintOf(pinOf(first).actorFp);
  const at = (/** @type {string} */ epoch) => ({ env: { RECEIPT_EPOCH: epoch, INTERLACE_ACTOR_FP: actor } });
  const log = logOf(await keptBy(first, at("1")), await keptBy(second, at("2")));
  const index = indexOf(actor, [entry(1, first, { status: "retired", compromise_notice: "bm90aWNl" }), entry(2, second)]);
  const { verified, refused } = await audit(log, publishedActor(index));
  assert.deepEqual(refused, [{ line: 1, reason: "the index says epoch 1's key leaked (compromise_notice)" }]);
  assert.deepEqual(verified.map(({ line }) => line), [2]);
});

test("an index that does not say what a check needs of it is refused, and says what is missing", async () => {
  const key = await receiptKey();
  const actor = fingerprintOf(pinOf(key).actorFp);
  const notFingerprint = 'its actor.fingerprint is not a fingerprint, which is "sha256:" and 64 lowercase hex digits';
  /** @type {Array<[string, string]>} */
  const cases = [
    ["{", "it is not JSON text"],
    ["null", notFingerprint],
    ["{}", notFingerprint],
    [indexOf(actor.toUpperCase(), [entry(1, key)]), notFingerprint],
    [JSON.stringify({ actor: { fingerprint: actor } }), "it names no epoch, so no key"],
    [indexOf(actor, []), "it names no epoch, so no key"],
    [indexOf(actor, [{ ...entry(1, key), epoch: "1" }]), "epochs[0] names no epoch"],
    [indexOf(actor, [entry(1, key), entry(-1, key)]), "epochs[1] names no epoch"],
    [indexOf(actor, [entry(1, key), entry(1, key)]), "it names epoch 1 twice"],
    [indexOf(actor, [entry(1, key, { pubkey: undefined })]), "it gives epoch 1 no pubkey"],
    [indexOf(actor, [entry(1, key, { pubkey: "AAAA" })]), "epoch 1's pubkey is 3 bytes, and an Ed25519 public key is 32"],
    [indexOf(actor, [entry(1, key, { compromise_notice: undefined })]), "it does not say whether epoch 1's key leaked (compromise_notice)"],
    [indexOf(actor, [entry(1, key, { compromise_notice: {} })]), "it does not say whether epoch 1's key leaked (compromise_notice)"],
  ];
  for (const [text, message] of cases) assert.throws(() => publishedActor(text), { name: "RangeError", message }, text);
});

// ── the command ───────────────────────────────────────────────────────────

/** `cloister receipts <argv>`: its exit code, and what it said on each stream. */
async function receipts(/** @type {string[]} */ ...argv) {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const output = /** @type {any} */ ({ log: (/** @type {string} */ line) => out.push(line), error: (/** @type {string} */ line) => err.push(line) });
  const code = await main(argv, { output });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** A directory of the test's own, and a function that writes a file in it. */
function files(/** @type {import("node:test").TestContext} */ t) {
  const dir = mkdtempSync(join(tmpdir(), "receipt-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return (/** @type {string} */ name, /** @type {string} */ text) => {
    writeFileSync(join(dir, name), text);
    return join(dir, name);
  };
}

test("the command exits 0 when every line verifies, and says who signed them, and when", async (t) => {
  const file = files(t);
  const key = await receiptKey();
  const kept = [await keptBy(key), await signedAgain(await keptBy(key), key, { timestampMs: Date.now() + 1000 })];
  const [first, last] = kept.map((each) => new Date(commitmentOf(each).timestampMs).toISOString());
  const actor = fingerprintOf(pinOf(key).actorFp);
  const said = { code: 0, out: `verified 2 of 2 lines: signed by ${actor} at epoch 1, from ${first} to ${last}`, err: "" };
  const log = file("receipts.jsonl", logOf(...kept));
  assert.deepEqual(await receipts("verify", log, "--key", key.publicKey), said);
  assert.deepEqual(await receipts("verify", "--key", key.publicKey, "--epoch", "1", "--actor", actor, log), said);
  const index = file("index.json", indexOf(actor, [entry(1, key)]));
  assert.deepEqual(await receipts("verify", log, "--index", index), said);
  // Whatever order they are kept in, from the first the gateway signed to the last.
  const reversed = file("reversed.jsonl", logOf(...[...kept].reverse()));
  assert.deepEqual(await receipts("verify", reversed, "--key", key.publicKey), said);
});

test("the command exits 3 when a line does not verify, and says which and why", async (t) => {
  const file = files(t);
  const [key, other] = [await receiptKey(), await receiptKey()];
  const actor = fingerprintOf(pinOf(key).actorFp);
  const at = { env: { RECEIPT_EPOCH: "2", INTERLACE_ACTOR_FP: actor } };
  const [first, second] = [await keptBy(key), await keptBy(other, at)];
  const log = file("receipts.jsonl", logOf({ ...first, status: 500 }, first, second));
  const index = file("index.json", indexOf(actor, [entry(2, other), entry(1, key)]));
  const [from, to] = [first, second].map((each) => new Date(commitmentOf(each).timestampMs).toISOString());
  assert.deepEqual(await receipts("verify", log, "--index", index), {
    code: 3,
    out: [
      "line 1: status 200 is not the response's status (500)",
      `verified 2 of 3 lines: signed by ${actor} at epoch 1 and 2, from ${from} to ${to}`,
    ].join("\n"),
    err: "",
  });
  const none = await receipts("verify", file("other.jsonl", logOf(second)), "--key", key.publicKey);
  assert.deepEqual(none, {
    code: 3,
    out: `line 1: pubkey unavailable for epoch 2 (the shim held it to a key not named here: ${other.publicKey})\nverified 0 of 1 lines`,
    err: "",
  });
});

test("--json says what each receipt covers, in the format the CLI declares, and exits as the text does", async (t) => {
  const file = files(t);
  const key = await receiptKey();
  const kept = await keptBy(key);
  const { timestampMs } = commitmentOf(kept);
  const requested = readCanonicalRequest(kept.request)?.ts;
  const { code, out, err } = await receipts("verify", file("receipts.jsonl", `${logOf(kept)}{}\n`), "--key", key.publicKey, "--json");
  assert.equal(err, "");
  assert.equal(code, 3);
  assert.deepEqual(ReceiptAuditSchema.parse(JSON.parse(out)), {
    formatVersion: "1.0",
    actor: fingerprintOf(pinOf(key).actorFp),
    verified: [{ line: 1, method: "POST", url: "http://127.0.0.1:8787/mcp", requestedMs: requested, status: 200, epoch: 1, signedMs: timestampMs }],
    refused: [{ line: 2, reason: "it is not a record as the shim writes one (cloister/kept-receipt/v1)" }],
  });
});

test("the command exits 1 when nothing could be checked, whatever it was asked to print", async (t) => {
  const file = files(t);
  const { publicKey } = await receiptKey();
  const empty = file("empty.jsonl", "");
  const holdsNone = `cloister receipts: ${empty} holds no record, so nothing was checked`;
  assert.deepEqual(await receipts("verify", empty, "--key", publicKey), { code: 1, out: "", err: holdsNone });
  const asked = await receipts("verify", empty, "--key", publicKey, "--json");
  assert.deepEqual([asked.code, asked.err], [1, holdsNone]);
  assert.deepEqual([JSON.parse(asked.out).verified, JSON.parse(asked.out).refused], [[], []]);

  const missing = `${empty}.none`;
  const notRead = (/** @type {string} */ path, /** @type {string} */ code) => ({ code: 1, out: "", err: `cloister receipts: ${path} could not be read (${code})` });
  assert.deepEqual(await receipts("verify", missing, "--key", publicKey), notRead(missing, "ENOENT"));
  assert.deepEqual(await receipts("verify", tmpdir(), "--key", publicKey), notRead(tmpdir(), "EISDIR"));
  assert.deepEqual(await receipts("verify", empty, "--index", missing), notRead(missing, "ENOENT"));
  const index = file("index.json", "[]");
  assert.deepEqual(await receipts("verify", empty, "--index", index), {
    code: 1,
    out: "",
    err: `cloister receipts: ${index} is not a discovery index this reads: its actor.fingerprint is not a fingerprint, ` +
      'which is "sha256:" and 64 lowercase hex digits',
  });
});

test("the command checks nothing until it is told whose receipts these should be, and says so without the log's own key", async (t) => {
  const file = files(t);
  const key = await receiptKey();
  const log = file("receipts.jsonl", logOf(await keptBy(key)));
  const { code, out, err } = await receipts("verify", log);
  assert.deepEqual([code, out], [2, ""]);
  assert.equal(
    err,
    "cloister receipts: say whose receipts these should be, with --key <key>, the gateway's receipt key, or --index <file>, " +
    "a saved copy of its /.well-known/interlace/index.json. Each line carries the key the shim used, but whoever writes the log " +
    "writes that too, so it shows nothing of the gateway",
  );
});

test("a command line that says something else than this command reads is refused with exit 2", async () => {
  const { publicKey } = await receiptKey();
  const actor = `sha256:${"0".repeat(64)}`;
  /** @type {Array<[string[], string]>} */
  const cases = [
    [["check"], 'unknown receipts command "check"'],
    [["verify", "a", "--key", publicKey, "--index", "b"], "--key and --index each say whose receipts these should be; give one"],
    [["verify", "a", "--index", "b", "--epoch", "1"], "--epoch and --actor go with --key; an index names both itself"],
    [["verify", "a", "--index", "b", "--actor", actor], "--epoch and --actor go with --key; an index names both itself"],
    [["verify", "a", "--key", "AAAA"], "--key is 3 bytes, and an Ed25519 public key is 32"],
    [["verify", "a", "--key", publicKey, "--epoch", "01"], "--epoch is not a whole number written in decimal digits"],
    [["verify", "a", "--key", publicKey, "--actor", "me"], '--actor is not a fingerprint, which is "sha256:" and 64 lowercase hex digits'],
  ];
  for (const [argv, message] of cases) {
    assert.deepEqual(await receipts(...argv), { code: 2, out: "", err: `cloister receipts: ${message}` }, argv.join(" "));
  }
  // What the flags' parser refuses, and the group with no command.
  assert.equal((await receipts("verify", "--key", publicKey)).code, 2);
  assert.equal((await receipts("verify", "a", "--keys", publicKey)).code, 2);
  const group = await receipts();
  assert.deepEqual([group.code, group.out], [2, ""]);
  assert.match(group.err, /cloister receipts verify \.\.\./);
});

test("a reason that quotes the receipt is printed as text a terminal only shows", async (t) => {
  const file = files(t);
  const key = await receiptKey();
  const kept = await keptBy(key);
  const receipt = base64UrlEncode(canonicalCbor({ "\u009b2J\u202e\n": 1 }));
  const log = file("receipts.jsonl", logOf({ ...kept, receipt }));
  const { code, out } = await receipts("verify", log, "--key", key.publicKey);
  assert.equal(code, 3);
  assert.equal(out, 'line 1: decode: receipt envelope has unexpected keys: ["\\u009b2J\\u202e\\n"]\nverified 0 of 1 lines');
  // In JSON the reason reads back as it is, and the text a terminal shows holds none of it.
  const json = (await receipts("verify", log, "--key", key.publicKey, "--json")).out;
  assert.ok(!json.includes("\u009b"), json);
  assert.equal(JSON.parse(json).refused[0].reason, 'decode: receipt envelope has unexpected keys: ["\u009b2J\u202e\\n"]');
});

test("a time no clock gives is said as the number the gateway signed, or refused where no number holds it", async (t) => {
  const file = files(t);
  const key = await receiptKey();
  const kept = await signedAgain(await keptBy(key), key, { timestampMs: Number.MAX_SAFE_INTEGER });
  const log = file("receipts.jsonl", logOf(kept));
  const { code, out } = await receipts("verify", log, "--key", key.publicKey);
  assert.equal(code, 0);
  assert.ok(out.endsWith("at epoch 1, from 9007199254740991 ms to 9007199254740991 ms"), out);
  assert.equal(JSON.parse((await receipts("verify", log, "--key", key.publicKey, "--json")).out).verified[0].signedMs, Number.MAX_SAFE_INTEGER);

  const past = await signedAgain(kept, key, { timestampMs: 2 ** 60 });
  assert.deepEqual(await refusals(logOf(past), pinnedActor(pinOf(key))), ["decode: timestamp_ms"]);
});
