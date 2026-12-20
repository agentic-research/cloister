// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A certificate authority made for one test run, and the server certificates
// it signs. A test of what a TLS client trusts needs a server whose
// certificate an authority signed, and an authority the client can be told
// of. Each is made when the test runs and kept nowhere: no key is committed.
//
// Node makes the keys and signs. It has nothing that writes a certificate, so
// the certificate is written here as RFC 5280 gives it, in DER (X.690): a
// serial number, the issuer's name and the subject's, the days it is valid,
// the subject's key, and the extensions the RFC has a conforming certificate
// carry. The authority's say it is one, what its key may sign, and which key
// it is (basicConstraints, keyUsage, subjectKeyIdentifier). A server's say
// the names it answers to, what its key is for, and which key signed it
// (subjectAltName, keyUsage, extKeyUsage, authorityKeyIdentifier). The keys
// are P-256 and the signatures ECDSA with SHA-256.
//
// lint/test/x509.test.mjs reads what it writes back with Node's parser. A
// test that serves one holds it too: a TLS library that could not read these
// certificates would refuse the handshake that test expects.

import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { isIPv4 } from "node:net";

/** A DER value: its tag, the length of its content, its content (X.690 §8.1). */
function der(tag, ...content) {
  const body = Buffer.concat(content);
  if (body.length > 0xffff) throw new Error(`a DER value of ${body.length} bytes is longer than this writer's two length bytes`);
  const length = body.length < 0x80 ? [body.length] : body.length < 0x100 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

const sequence = (...items) => der(0x30, ...items);
const set = (...items) => der(0x31, ...items);
const octetString = (bytes) => der(0x04, bytes);
// A BIT STRING of whole bytes: its first content byte counts the unused bits.
const bitString = (bytes) => der(0x03, Buffer.from([0]), bytes);
const utf8String = (text) => der(0x0c, Buffer.from(text, "utf8"));
const TRUE = der(0x01, Buffer.from([0xff]));

/** An OBJECT IDENTIFIER from its dotted form (X.690 §8.19). */
function oid(dotted) {
  const [first, second, ...rest] = dotted.split(".").map(Number);
  const bytes = [40 * first + second];
  for (const arc of rest) {
    const group = [arc & 0x7f];
    for (let left = arc >>> 7; left > 0; left >>>= 7) group.unshift((left & 0x7f) | 0x80);
    bytes.push(...group);
  }
  return der(0x06, Buffer.from(bytes));
}

// RFC 5280 §4.1.2.5: a date through 2049 is a UTCTime, with two digits of
// the year, and a later one a GeneralizedTime, with four.
function time(date) {
  const digits = date.toISOString().replaceAll(/[-:T]/g, "").slice(0, 14);
  return date.getUTCFullYear() < 2050 ? der(0x17, Buffer.from(`${digits.slice(2)}Z`)) : der(0x18, Buffer.from(`${digits}Z`));
}

/** A Name of one attribute, the common name. */
const name = (commonName) => sequence(set(sequence(oid("2.5.4.3"), utf8String(commonName))));

// ecdsa-with-SHA256 (RFC 5758 §3.2), which takes no parameters.
const ECDSA_SHA256 = sequence(oid("1.2.840.10045.4.3.2"));

/** An extension: its identifier, whether a reader must understand it (left out when not, as DER leaves a default), its value. */
const extension = (id, critical, value) => sequence(oid(id), ...(critical ? [TRUE] : []), octetString(value));

/** basicConstraints (RFC 5280 §4.2.1.9) of a certificate that signs others, which an authority marks critical. */
const authorityConstraints = () => extension("2.5.29.19", true, sequence(TRUE));

// keyUsage (RFC 5280 §4.2.1.3), a BIT STRING numbered from its first bit:
// an authority signs certificates and revocation lists (bits 5 and 6, one
// bit of the byte unused), and a server signs its handshake (bit 0, seven
// unused).
const AUTHORITY_KEY_USAGE = extension("2.5.29.15", true, der(0x03, Buffer.from([1, 0b0000_0110])));
const SERVER_KEY_USAGE = extension("2.5.29.15", true, der(0x03, Buffer.from([7, 0b1000_0000])));

/** extKeyUsage (RFC 5280 §4.2.1.12): the key authenticates a TLS server. */
const SERVER_AUTHENTICATION = extension("2.5.29.37", false, sequence(oid("1.3.6.1.5.5.7.3.1")));

/** Which key a public key is: the first 160 bits of the SHA-256 of its SubjectPublicKeyInfo (RFC 7093 §2). */
const keyIdentifier = (publicKey) => createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest().subarray(0, 20);

/** subjectKeyIdentifier (RFC 5280 §4.2.1.2), and authorityKeyIdentifier (§4.2.1.1), which names the signing key by it. */
const subjectKey = (publicKey) => extension("2.5.29.14", false, octetString(keyIdentifier(publicKey)));
const authorityKey = (publicKey) => extension("2.5.29.35", false, sequence(der(0x80, keyIdentifier(publicKey))));

/** subjectAltName (RFC 5280 §4.2.1.6): each DNS name, and each IPv4 address. */
function alternativeNames(names) {
  return extension(
    "2.5.29.17",
    false,
    sequence(...names.map((n) => (isIPv4(n) ? der(0x87, Buffer.from(n.split(".").map(Number))) : der(0x82, Buffer.from(n, "ascii"))))),
  );
}

const pem = (bytes) => `-----BEGIN CERTIFICATE-----\n${bytes.toString("base64").match(/.{1,64}/g).join("\n")}\n-----END CERTIFICATE-----\n`;

/** A certificate for `subject`'s key, signed with `issuerKey`, valid from an hour ago for a day. */
function certificate({ subject, issuer, key, issuerKey, extensions }) {
  const now = Date.now();
  const tbs = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))), // version 3, the one with extensions
    der(0x02, Buffer.from([0x01]), randomBytes(8)), // a positive serial number
    ECDSA_SHA256,
    name(issuer),
    sequence(time(new Date(now - 3_600_000)), time(new Date(now + 86_400_000))),
    name(subject),
    key.export({ type: "spki", format: "der" }),
    der(0xa3, sequence(...extensions)),
  );
  return pem(sequence(tbs, ECDSA_SHA256, bitString(sign("sha256", tbs, issuerKey))));
}

const keyPair = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" });

/**
 * A certificate authority for one test run.
 *
 * @param {string} commonName the authority's name, which its certificates carry as their issuer
 * @returns {{certificate: string, issue: (names: string[]) => {certificate: string, key: string}}}
 *   its own certificate, in PEM, which a client that trusts it is given; and
 *   `issue(names)`, a certificate for a server that answers to `names` (DNS
 *   names and IPv4 addresses, the first its common name) with that server's
 *   private key, each in PEM
 */
export function testAuthority(commonName) {
  const own = keyPair();
  return {
    certificate: certificate({
      subject: commonName,
      issuer: commonName,
      key: own.publicKey,
      issuerKey: own.privateKey,
      extensions: [authorityConstraints(), AUTHORITY_KEY_USAGE, subjectKey(own.publicKey)],
    }),
    issue(names) {
      const server = keyPair();
      return {
        certificate: certificate({
          subject: names[0],
          issuer: commonName,
          key: server.publicKey,
          issuerKey: own.privateKey,
          extensions: [alternativeNames(names), SERVER_KEY_USAGE, SERVER_AUTHENTICATION, subjectKey(server.publicKey), authorityKey(own.publicKey)],
        }),
        key: server.privateKey.export({ type: "pkcs8", format: "pem" }),
      };
    },
  };
}
