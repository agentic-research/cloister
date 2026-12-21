// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `cloister dev bootstrap` writes INTERLACE_ACTOR_FP, the fingerprint the
// identity surfaces publish, from the INTERLACE_ROOT_PUBKEY in the same file.
// It derives it with the runtime's own functions: the key as the CA bundle's
// verifier reads it (rootPublicKeyBytes), digested by fingerprintFromPubkey.
// These hold what it writes to what the runtime derives from the same text,
// and hold that a text the runtime cannot read as a root key is reported, not
// digested.

import assert from "node:assert/strict";
import { test } from "node:test";

import { bootstrapLocalDev } from "../../lib/dev/bootstrap.mjs";
import { fingerprintFromPubkey } from "../../../src/routes/actor-fingerprint.ts";

/** A key whose base64 holds `/`, so the two alphabets write it differently. */
const KEY = Buffer.alloc(32, 0xff);

/**
 * Run bootstrap offline over an .env.local that holds `pubkeyText` as the root
 * key, and `more` after it; returns what it reported, wrote and logged.
 */
async function bootstrapWith(pubkeyText, more = "") {
  const written = [];
  const logged = [];
  const result = await bootstrapLocalDev({
    root: "/nonexistent-bootstrap-test",
    env: {},
    fetchImpl: async () => assert.fail("a key in the file is not fetched"),
    spawn: () => assert.fail("a key in the file is not asked of signet"),
    exists: () => true,
    read: () => `INTERLACE_ROOT_PUBKEY=${pubkeyText}\n${more}`,
    write: (_path, contents) => written.push(contents),
    random: () => Buffer.alloc(32, 1),
    log: (line) => logged.push(line),
  });
  assert.equal(written.length, 1, "bootstrap writes .env.local once");
  return { outcome: result.actorFpOutcome, written: written[0], logged: logged.join("\n") };
}

/** What bootstrap reports, writes and logs of a key text the runtime refuses. */
async function assertRefused(text, detail) {
  const { outcome, written, logged } = await bootstrapWith(text);
  assert.equal(outcome.kind, "skipped", `${text} is refused`);
  assert.equal(outcome.reason, "pubkey-unreadable");
  assert.match(outcome.detail, detail, "the reader's own message is kept");
  assert.ok(!written.includes("INTERLACE_ACTOR_FP="), "no fingerprint is written");
  assert.match(logged, /cannot read INTERLACE_ROOT_PUBKEY as a root public key/);
}

test("bootstrap writes the fingerprint the runtime derives from the key", async () => {
  const expected = await fingerprintFromPubkey(new Uint8Array(KEY));
  const { outcome, written } = await bootstrapWith(KEY.toString("base64"));
  assert.deepEqual(outcome, { kind: "derived", value: expected });
  assert.ok(written.includes(`INTERLACE_ACTOR_FP=${expected}\n`), "the fingerprint is written to .env.local");
});

test("bootstrap reads the key as the runtime reads it: either alphabet, padded or not", async () => {
  const expected = await fingerprintFromPubkey(new Uint8Array(KEY));
  const standard = KEY.toString("base64");
  const texts = [standard, standard.replace(/=+$/, ""), KEY.toString("base64url")];
  assert.equal(new Set(texts).size, 3, "the three texts differ");
  for (const text of texts) {
    const { outcome } = await bootstrapWith(text);
    assert.equal(outcome.value, expected, `${text} is read as the key`);
  }
});

test("a key text that is not base64 is reported, not digested", async () => {
  // Node's Buffer skips a character outside the alphabet and decodes the rest;
  // the runtime refuses the text, so no fingerprint of it is the key's.
  const standard = KEY.toString("base64");
  for (const text of [`${standard.slice(0, 10)}!${standard.slice(10)}`, `${standard} trailing`]) {
    await assertRefused(text, /character/i);
  }
});

test("a key of any length but an Ed25519 key's 32 bytes is reported, not digested", async () => {
  for (const length of [1, 31, 33, 64]) {
    await assertRefused(Buffer.alloc(length, 0xff).toString("base64"), new RegExp(`is ${length} bytes`));
  }
});

test("a fingerprint that matches the key is kept, and one that does not is corrected", async () => {
  const expected = await fingerprintFromPubkey(new Uint8Array(KEY));
  const standard = KEY.toString("base64");
  const kept = await bootstrapWith(standard, `INTERLACE_ACTOR_FP=${expected}\n`);
  assert.deepEqual(kept.outcome, { kind: "kept", value: expected });
  const stale = `sha256:${"0".repeat(64)}`;
  const corrected = await bootstrapWith(standard, `INTERLACE_ACTOR_FP=${stale}\n`);
  assert.deepEqual(corrected.outcome, { kind: "corrected", value: expected });
  assert.ok(corrected.written.includes(`INTERLACE_ACTOR_FP=${expected}\n`));
  assert.ok(!corrected.written.includes(stale));
});
