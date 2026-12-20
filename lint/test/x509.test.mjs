// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint/lib/x509.mjs writes certificates for a test of what a TLS client
// trusts. These read what it writes back with Node's own parser, so a
// certificate that says something else than the test meant fails here, and
// not as a handshake some other test expected to succeed.
//
// Run with:
//   node --test lint/test/x509.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { X509Certificate, createPrivateKey, createPublicKey } from "node:crypto";

import { testAuthority } from "../lib/x509.mjs";

test("an authority's certificate is its own, says it signs certificates, and is valid now", () => {
  const certificate = new X509Certificate(testAuthority("an authority").certificate);
  assert.equal(certificate.subject, "CN=an authority");
  assert.equal(certificate.issuer, "CN=an authority");
  assert.equal(certificate.ca, true);
  assert.equal(certificate.verify(certificate.publicKey), true, "it is signed with its own key");
  const now = Date.now();
  assert.ok(Date.parse(certificate.validFrom) < now && now < Date.parse(certificate.validTo), `valid now (${certificate.validFrom} to ${certificate.validTo})`);
});

test("a server's certificate is signed by its authority, names what it answers to, and matches the key it comes with", () => {
  const authority = testAuthority("an authority");
  const issued = authority.issue(["localhost", "127.0.0.1"]);
  const certificate = new X509Certificate(issued.certificate);
  const signer = new X509Certificate(authority.certificate);
  assert.equal(certificate.subject, "CN=localhost");
  assert.equal(certificate.issuer, signer.subject);
  assert.equal(certificate.ca, false);
  assert.equal(certificate.checkIssued(signer), true, "its issuer and its authority key identifier are the authority's");
  assert.equal(certificate.verify(signer.publicKey), true, "it is signed with the authority's key");
  assert.equal(certificate.subjectAltName, "DNS:localhost, IP Address:127.0.0.1");
  assert.equal(certificate.checkHost("localhost"), "localhost");
  assert.equal(certificate.checkIP("127.0.0.1"), "127.0.0.1");
  assert.equal(certificate.checkHost("example.com"), undefined, "it answers to no other name");
  assert.deepEqual(certificate.keyUsage, ["1.3.6.1.5.5.7.3.1"], "its key is for authenticating a TLS server (extKeyUsage)");
  const pair = createPublicKey(createPrivateKey(issued.key)).export({ type: "spki", format: "der" });
  assert.deepEqual(certificate.publicKey.export({ type: "spki", format: "der" }), pair, "the key it comes with is the one it certifies");
  const now = Date.now();
  assert.ok(Date.parse(certificate.validFrom) < now && now < Date.parse(certificate.validTo), `valid now (${certificate.validFrom} to ${certificate.validTo})`);
});

test("two authorities of one name are two: neither's key verifies what the other issued", () => {
  const one = testAuthority("an authority");
  const other = testAuthority("an authority");
  const issued = new X509Certificate(one.issue(["localhost"]).certificate);
  assert.equal(issued.verify(new X509Certificate(one.certificate).publicKey), true);
  assert.equal(issued.verify(new X509Certificate(other.certificate).publicKey), false);
});
