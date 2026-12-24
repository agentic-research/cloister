// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A run's certificate authority (cli/lib/harness/dev-authority.mjs): what each
// certificate it issues is, read by Node's X.509 parser, which is not the
// writer's, and the digest a confined run's certificates commit to, held to
// LLO's confinement/v1 vectors with the CAS wasm the gateway hashes with.
// test/wire/run-certificate.test.ts reads the same certificates with the
// gateway's own verifier, in workerd, where it runs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { X509Certificate, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { CAS_WASM } from "../../lib/dev/worker-artifacts.mjs";
import { RUN_EPOCH, confinementDigest, devAuthority } from "../../lib/harness/dev-authority.mjs";
import { base64Decode } from "../../../src/wire/base64.ts";
import { hexEncode } from "../../../src/wire/hex.ts";
import { MAX_CLOCK_SKEW_MS } from "../../../src/wire/lease-envelope.ts";
import { canonicalCbor } from "../../../src/wire/receipts-cbor.ts";
import { commitmentCborMap, decodeCommitment, encodeCommitment } from "../../../src/wire/receipts.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** When the test's clock reads: a whole Unix second, in milliseconds. */
const NOW_MS = 1_800_000_000_000;

/** The master's public key as a key Node verifies with. */
function masterKey(/** @type {{masterPubB64Std: string}} */ authority) {
  return createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(base64Decode(authority.masterPubB64Std)).toString("base64url") },
    format: "jwk",
  });
}

test("a certificate the authority issues is X.509 its master signs, naming a key of its own", async () => {
  const authority = await devAuthority({ lifetimeSeconds: 300, confinementDigest: null, now: () => NOW_MS });
  const issued = await authority.issue();
  const cert = new X509Certificate(Buffer.from(issued.certDerB64Url, "base64url"));
  assert.equal(cert.verify(masterKey(authority)), true, "the master signs it");
  assert.equal(cert.issuer, "");
  assert.equal(cert.subject, "");
  assert.equal(cert.publicKey.asymmetricKeyType, "ed25519");
  assert.equal(cert.publicKey.export({ format: "jwk" }).x, issued.ephemeralPubB64Url);
  // The seed it gives is the private half of the key the certificate names.
  const privateKey = createPrivateKey({
    key: { kty: "OKP", crv: "Ed25519", d: issued.ephemeralPrivSeedB64Url, x: issued.ephemeralPubB64Url },
    format: "jwk",
  });
  const message = Buffer.from("a request the shim signs");
  assert.equal(verify(null, message, cert.publicKey, sign(null, message, privateKey)), true);
});

test("a certificate is valid from the second it is issued for the lifetime, and says so", async () => {
  let clock = NOW_MS + 999;
  const authority = await devAuthority({ lifetimeSeconds: 61, confinementDigest: null, now: () => clock });
  const first = await authority.issue();
  assert.deepEqual([first.notBefore, first.notAfter], [NOW_MS / 1000, NOW_MS / 1000 + 61]);
  const cert = new X509Certificate(Buffer.from(first.certDerB64Url, "base64url"));
  assert.deepEqual([cert.validFromDate.getTime(), cert.validToDate.getTime()], [NOW_MS, NOW_MS + 61_000]);
  clock = NOW_MS + 30_000;
  const later = await authority.issue();
  assert.deepEqual([later.notBefore, later.notAfter], [NOW_MS / 1000 + 30, NOW_MS / 1000 + 91]);
});

test("each certificate has a serial and a key of its own, under one master", async () => {
  const authority = await devAuthority({ lifetimeSeconds: 300, confinementDigest: null });
  const issued = [await authority.issue(), await authority.issue(), await authority.issue()];
  const certs = issued.map((c) => new X509Certificate(Buffer.from(c.certDerB64Url, "base64url")));
  assert.deepEqual(certs.map((c) => c.serialNumber), ["01", "02", "03"]);
  assert.equal(new Set(issued.map((c) => c.ephemeralPubB64Url)).size, 3);
  for (const cert of certs) assert.equal(cert.verify(masterKey(authority)), true);
});

test("the authority's peer fingerprint is sha256: and the hex of the first 12 bytes of its master key's SHA-256", async () => {
  const authority = await devAuthority({ lifetimeSeconds: 300, confinementDigest: null });
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", base64Decode(authority.masterPubB64Std)));
  assert.equal(authority.peerFp, `sha256:${hexEncode(digest.subarray(0, 12))}`);
  assert.equal(authority.epoch, RUN_EPOCH);
  assert.equal(authority.lifetimeSeconds, 300);
});

test("every run's master is its own, and the authority gives nothing but its public half", async () => {
  const one = await devAuthority({ lifetimeSeconds: 300, confinementDigest: null });
  const other = await devAuthority({ lifetimeSeconds: 300, confinementDigest: null });
  assert.notEqual(one.masterPubB64Std, other.masterPubB64Std);
  const cert = new X509Certificate(Buffer.from((await other.issue()).certDerB64Url, "base64url"));
  assert.equal(cert.verify(masterKey(one)), false);
  assert.deepEqual(Object.keys(one), [
    "masterPubB64Std", "peerFp", "epoch", "issuedAtMs", "lifetimeSeconds", "actorFp", "signReceipt", "issue",
  ]);
});

test("the authority says when it was made, by the clock it is given, whatever it issues later", async () => {
  let clock = NOW_MS + 7;
  const authority = await devAuthority({ lifetimeSeconds: 300, confinementDigest: null, now: () => clock });
  assert.equal(authority.issuedAtMs, NOW_MS + 7);
  clock = NOW_MS + 60_000;
  await authority.issue();
  assert.equal(authority.issuedAtMs, NOW_MS + 7);
});

test("the master's private half is a key Web Crypto will not export", async (t) => {
  const generateKey = t.mock.method(crypto.subtle, "generateKey");
  const authority = await devAuthority({ lifetimeSeconds: 300, confinementDigest: null });
  await authority.issue();
  // Of the keys the authority made, the master is the one whose public half
  // it gives; each certificate's key is another.
  const pairs = await Promise.all(generateKey.mock.calls.map((call) => call.result));
  const masterPub = base64Decode(authority.masterPubB64Std);
  const masters = [];
  for (const pair of pairs) {
    const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    if (Buffer.from(pub).equals(Buffer.from(masterPub))) masters.push(pair);
  }
  assert.equal(pairs.length, 2);
  assert.equal(masters.length, 1);
  assert.equal(masters[0].privateKey.extractable, false);
});

/** A commitment to an answer of the gateway's, as the emitter writes one, signed by `authority` at `nowMs`. */
function commitmentOf(authority, nowMs, more = {}) {
  return {
    nonce: new Uint8Array(16).fill(0x42),
    requestHash: new Uint8Array(32).fill(0x01),
    status: 200,
    bodyHash: new Uint8Array(32).fill(0x02),
    headersHash: new Uint8Array(32).fill(0x03),
    timestampMs: nowMs,
    actorFp: authority.actorFp,
    epoch: authority.epoch,
    ...more,
  };
}

test("the authority signs a commitment that names it under its master, and names itself by the SHA-256 of its master's public key", async () => {
  const authority = await devAuthority({ lifetimeSeconds: 300, confinementDigest: null, now: () => NOW_MS });
  const masterPub = base64Decode(authority.masterPubB64Std);
  assert.deepEqual(authority.actorFp, new Uint8Array(await crypto.subtle.digest("SHA-256", masterPub)));
  // §2.1's eight keys, and with origins_hash, the optional key a gateway writes.
  for (const more of [{}, { originsHash: new Uint8Array(32).fill(0x04) }]) {
    const bytes = encodeCommitment(commitmentOf(authority, NOW_MS, more));
    const signed = await authority.signReceipt(bytes);
    assert.equal(signed.ok, true, JSON.stringify(signed));
    assert.equal(signed.epoch, RUN_EPOCH);
    assert.equal(verify(null, bytes, masterKey(authority), signed.signature), true);
  }
  // Within the lease's bound of its clock, either side.
  for (const timestampMs of [NOW_MS - MAX_CLOCK_SKEW_MS, NOW_MS + MAX_CLOCK_SKEW_MS]) {
    const signed = await authority.signReceipt(encodeCommitment(commitmentOf(authority, timestampMs)));
    assert.equal(signed.ok, true, String(timestampMs));
  }
});

test("it signs the bytes it was asked to as they were when it was asked, and its fingerprint is given as a copy", async () => {
  const authority = await devAuthority({ lifetimeSeconds: 300, confinementDigest: null, now: () => NOW_MS });
  const given = authority.actorFp;
  given.fill(0);
  assert.notDeepEqual(authority.actorFp, given, "writing to the fingerprint given changes the authority's not at all");
  const bytes = encodeCommitment(commitmentOf(authority, NOW_MS));
  const asked = bytes.slice();
  const pending = authority.signReceipt(bytes);
  bytes.fill(0);
  const signed = await pending;
  assert.equal(signed.ok, true);
  assert.equal(verify(null, asked, masterKey(authority), signed.signature), true);
});

test("it signs nothing the gateway's reader does not read as a commitment of its own, and says why with notme's codes", async () => {
  const authority = await devAuthority({ lifetimeSeconds: 300, confinementDigest: null, now: () => NOW_MS });
  const commitment = commitmentOf(authority, NOW_MS);
  const map = commitmentCborMap(commitment);
  const { nonce: _nonce, ...withoutNonce } = map;
  // The status written in more bytes than it takes, which no canonical reader admits.
  const canonical = Buffer.from(encodeCommitment(commitment));
  const status = Buffer.concat([Buffer.from([0x66]), Buffer.from("status"), Buffer.from([0x18, 0xc8])]);
  const at = canonical.indexOf(status);
  assert.ok(at >= 0, "the commitment writes its status as one byte after the head");
  const longStatus = Buffer.concat([
    canonical.subarray(0, at + 7), Buffer.from([0x19, 0x00, 0xc8]), canonical.subarray(at + status.length),
  ]);
  const certificate = Buffer.from((await authority.issue()).certDerB64Url, "base64url");

  // Bytes the reader refuses, with the reader's reason.
  for (const [what, bytes] of [
    ["no bytes", new Uint8Array(0)],
    ["a certificate the authority issued", certificate],
    ["a map with a key §2.1 does not name", canonicalCbor({ ...map, signer: "fixture" })],
    ["a map without a key §2.1 requires", canonicalCbor(withoutNonce)],
    ["a status written in more bytes than it takes", longStatus],
  ]) {
    const read = decodeCommitment(bytes);
    assert.equal(read.ok, false, what);
    assert.deepEqual(await authority.signReceipt(bytes), { ok: false, code: "NOT_A_COMMITMENT", message: read.reason }, what);
  }

  // Commitments it does not sign, as notme's signer names them.
  for (const [more, code, message] of [
    [{ status: 404 }, "STATUS_NOT_2XX", "\"status\" must be 200..299, not 404"],
    [{ timestampMs: NOW_MS - MAX_CLOCK_SKEW_MS - 1 }, "TIMESTAMP_OUT_OF_RANGE",
      `"timestamp_ms" is ${NOW_MS - MAX_CLOCK_SKEW_MS - 1}, more than ${MAX_CLOCK_SKEW_MS} ms from the authority's clock`],
    [{ timestampMs: NOW_MS + MAX_CLOCK_SKEW_MS + 1 }, "TIMESTAMP_OUT_OF_RANGE",
      `"timestamp_ms" is ${NOW_MS + MAX_CLOCK_SKEW_MS + 1}, more than ${MAX_CLOCK_SKEW_MS} ms from the authority's clock`],
    [{ actorFp: new Uint8Array(32).fill(0x55) }, "ACTOR_FP_MISMATCH",
      "\"actor_fp\" is not the SHA-256 of this authority's master public key"],
    [{ epoch: RUN_EPOCH + 1 }, "EPOCH_MISMATCH", `"epoch" is ${RUN_EPOCH + 1}, and this authority's epoch is ${RUN_EPOCH}`],
    [{ delegation: new TextEncoder().encode("fixture-agent") }, "DELEGATION_MISMATCH",
      "the commitment names a \"delegation\", and this authority derives none"],
  ]) {
    assert.deepEqual(
      await authority.signReceipt(encodeCommitment({ ...commitment, ...more })),
      { ok: false, code, message },
      code,
    );
  }
});

test("it makes notme's checks in notme's order: a commitment with two faults is refused by the one checked first", async () => {
  const authority = await devAuthority({ lifetimeSeconds: 300, confinementDigest: null, now: () => NOW_MS });
  const late = { timestampMs: NOW_MS + MAX_CLOCK_SKEW_MS + 1 };
  const otherActor = { actorFp: new Uint8Array(32).fill(0x55) };
  const otherEpoch = { epoch: RUN_EPOCH + 1 };
  const delegated = { delegation: new TextEncoder().encode("fixture-agent") };
  for (const [faults, code] of [
    [{ status: 404, ...late }, "STATUS_NOT_2XX"],
    [{ ...late, ...otherActor }, "TIMESTAMP_OUT_OF_RANGE"],
    [{ ...otherActor, ...otherEpoch }, "ACTOR_FP_MISMATCH"],
    [{ ...otherEpoch, ...delegated }, "EPOCH_MISMATCH"],
  ]) {
    const refused = await authority.signReceipt(encodeCommitment(commitmentOf(authority, NOW_MS, faults)));
    assert.equal(refused.ok ? "signed" : refused.code, code);
  }

  // Bytes the reader does not read as a commitment are refused as such,
  // whatever else of them notme's checks would refuse.
  const unnamedKey = canonicalCbor({ ...commitmentCborMap(commitmentOf(authority, NOW_MS, { status: 404 })), signer: "fixture" });
  const unread = await authority.signReceipt(unnamedKey);
  assert.equal(unread.ok ? "signed" : unread.code, "NOT_A_COMMITMENT");

  // The bytes are checked last: a delegation the reader reads, with a time it
  // rounds, past 2^53 ms, is refused for the delegation.
  const nowMs = 2 ** 53 + 2;
  const late53 = await devAuthority({ lifetimeSeconds: 300, confinementDigest: null, now: () => nowMs });
  const rounded = canonicalCbor({
    ...commitmentCborMap(commitmentOf(late53, nowMs, delegated)),
    timestamp_ms: 2n ** 53n + 1n,
  });
  const read = decodeCommitment(rounded);
  assert.equal(read.ok, true, "the reader reads it");
  const refused = await late53.signReceipt(rounded);
  assert.equal(refused.ok ? "signed" : refused.code, "DELEGATION_MISMATCH");
});

test("it signs only bytes that are the commitment they are read as: a time the reader rounds is NOT_CANONICAL", async () => {
  // A clock no run reads, past 2^53 ms, so the time checks pass and the
  // reading alone differs from the bytes: the reader reads a time as a number.
  const nowMs = 2 ** 53 + 2;
  const authority = await devAuthority({ lifetimeSeconds: 300, confinementDigest: null, now: () => nowMs });
  const bytes = canonicalCbor({ ...commitmentCborMap(commitmentOf(authority, nowMs)), timestamp_ms: 2n ** 53n + 1n });
  const read = decodeCommitment(bytes);
  assert.equal(read.ok, true);
  assert.equal(read.value.timestampMs, 2 ** 53, "the reader rounds the time");
  assert.deepEqual(await authority.signReceipt(bytes), {
    ok: false,
    code: "NOT_CANONICAL",
    message: "the commitment checked does not encode to the bytes given",
  });
});

test("a lifetime that is not a whole number of seconds, one or more, is refused", async () => {
  for (const lifetimeSeconds of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
    await assert.rejects(devAuthority({ lifetimeSeconds, confinementDigest: null }), {
      name: "RangeError",
      message: `a run's certificates live at least a second, not ${lifetimeSeconds}`,
    }, String(lifetimeSeconds));
  }
});

test("a confined run's digest is the BLAKE3-256 of the manifest's canonical JSON, as every LLO case pins it", async () => {
  const wasm = readFileSync(resolve(ROOT, CAS_WASM.path));
  const dir = resolve(ROOT, "test/fixtures/llo-confinement-v1/test-vectors");
  const cases = ["manifest-port-list.json", "manifest-guest-port.json"]
    .flatMap((file) => JSON.parse(readFileSync(resolve(dir, file), "utf8")).cases);
  assert.ok(cases.length > 0, "the vendored vectors carry cases");
  for (const c of cases) {
    assert.equal(`blake3-256:${hexEncode(await confinementDigest(c.input, wasm))}`, c.confinementDigest, c.name);
  }
});
