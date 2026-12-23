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
  assert.deepEqual(Object.keys(one), ["masterPubB64Std", "peerFp", "epoch", "lifetimeSeconds", "issue"]);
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
