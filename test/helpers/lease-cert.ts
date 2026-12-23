// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Test helper: a certificate authority made when a test runs, which mints
// Interlace lease certificates for the scopes a test names.
//
// The golden certificates in `test/wire/fixtures/cert-chain.ts` are LLO's
// vectors, and their master's private key is in no fixture, so a test that
// needs a certificate for a scope the fixture does not carry mints one here.
// The master is an Ed25519 key generated with Web Crypto for each authority;
// no key is committed. A minted certificate is written as LLO's fixture
// generator writes the golden ones (`tbsCertificate`, held to CERT_FULL's
// bytes by lease-cert.test.ts), with the same validity window, and its
// subject key is the fixture's ephemeral key, so `signedRequest` and
// `signedMcpRequest` sign for it as they sign for the golden ones.

import { base64Encode, base64UrlDecode, base64UrlEncode } from "../../src/wire/base64.ts";
import { EPHEMERAL_PUBKEY_B64 } from "../wire/fixtures/cert-chain.ts";

/** The claims a minted certificate carries in its Interlace extensions. */
export interface LeaseClaims {
  /** The scope claim's text, written as given: a test may mint one the grammar refuses. */
  scope:   string;
  /** The epoch claim; 7, as the golden certificates carry, when unset. */
  epoch?:  number;
  /** The peer fingerprint claim; the golden certificates' when unset. */
  peerFp?: string;
}

/** An authority a test made: the master key a CA bundle names, and a minter of certificates it signs. */
export interface TestAuthority {
  /** The master's public key in standard base64 (RFC 4648 §4), as a CA bundle's `keys` write it. */
  readonly masterPubkeyB64Std: string;
  /** A certificate for `claims`, as `Authorization: Signet <cert>` carries it (base64url, no padding). */
  mint(claims: LeaseClaims): Promise<string>;
}

/** An authority with a master key of its own, generated now. */
export async function testAuthority(): Promise<TestAuthority> {
  const master = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
  const masterPub = new Uint8Array((await crypto.subtle.exportKey("raw", master.publicKey)) as ArrayBuffer);
  const subjectPub = base64UrlDecode(EPHEMERAL_PUBKEY_B64);
  return {
    masterPubkeyB64Std: base64Encode(masterPub),
    async mint(claims) {
      const tbs = tbsCertificate(claims, subjectPub);
      const signature = new Uint8Array(
        (await crypto.subtle.sign("Ed25519", master.privateKey, tbs as BufferSource)) as ArrayBuffer,
      );
      return base64UrlEncode(der(SEQUENCE, tbs, der(SEQUENCE, oid(ED25519)), der(BIT_STRING, new Uint8Array([0]), signature)));
    },
  };
}

/**
 * The TBSCertificate (RFC 5280 §4.1) of a lease certificate for `claims` and
 * the subject key `subjectPub`: version 3, serial 1, Ed25519, an empty issuer
 * and subject, the golden certificates' validity window, and the three
 * Interlace extensions (epoch, peer fingerprint, scope), none critical.
 */
export function tbsCertificate(claims: LeaseClaims, subjectPub: Uint8Array): Uint8Array {
  return der(SEQUENCE,
    der(EXPLICIT_0, integer(2)),
    integer(1),
    der(SEQUENCE, oid(ED25519)),
    der(SEQUENCE),
    der(SEQUENCE, der(UTC_TIME, ascii(NOT_BEFORE_TIME)), der(UTC_TIME, ascii(NOT_AFTER_TIME))),
    der(SEQUENCE),
    der(SEQUENCE, der(SEQUENCE, oid(ED25519)), der(BIT_STRING, new Uint8Array([0]), subjectPub)),
    der(EXPLICIT_3, der(SEQUENCE,
      extension(EPOCH_OID, integer(claims.epoch ?? 7)),
      extension(PEER_FP_OID, der(UTF8_STRING, new TextEncoder().encode(claims.peerFp ?? "sha256:abc123def456"))),
      extension(SCOPE_OID, der(UTF8_STRING, new TextEncoder().encode(claims.scope))),
    )),
  );
}

// The golden certificates' window, NOT_BEFORE and NOT_AFTER, as UTCTime writes them (RFC 5280 §4.1.2.5.1).
const NOT_BEFORE_TIME = "231114221320Z";
const NOT_AFTER_TIME  = "491231235959Z";

const ED25519     = "1.3.101.112";
const EPOCH_OID   = "1.3.6.1.4.1.99999.1.4";
const PEER_FP_OID = "1.3.6.1.4.1.99999.1.5";
const SCOPE_OID   = "1.3.6.1.4.1.99999.1.6";

const INTEGER      = 0x02;
const BIT_STRING   = 0x03;
const OCTET_STRING = 0x04;
const OBJECT_ID    = 0x06;
const UTF8_STRING  = 0x0C;
const UTC_TIME     = 0x17;
const SEQUENCE     = 0x30;
const EXPLICIT_0   = 0xA0;
const EXPLICIT_3   = 0xA3;

function extension(id: string, value: Uint8Array): Uint8Array {
  return der(SEQUENCE, oid(id), der(OCTET_STRING, value));
}

/** A DER element (X.690 §8.1): its tag, its length in the definite form, and its contents. */
function der(tag: number, ...contents: Uint8Array[]): Uint8Array {
  const body = concat(contents);
  return concat([new Uint8Array([tag]), length(body.length), body]);
}

/** A definite length (X.690 §8.1.3): one octet below 128, else the long form. */
function length(n: number): Uint8Array {
  if (n < 0x80) return new Uint8Array([n]);
  const octets: number[] = [];
  for (let rest = n; rest > 0; rest = Math.floor(rest / 256)) octets.unshift(rest % 256);
  return new Uint8Array([0x80 | octets.length, ...octets]);
}

/** A nonnegative INTEGER in its fewest octets (X.690 §8.3), with a leading 0 where the top bit is set. */
function integer(n: number): Uint8Array {
  const octets: number[] = [];
  for (let rest = n; rest > 0; rest = Math.floor(rest / 256)) octets.unshift(rest % 256);
  if (octets.length === 0 || (octets[0]! & 0x80) !== 0) octets.unshift(0);
  return der(INTEGER, new Uint8Array(octets));
}

/** An OBJECT IDENTIFIER (X.690 §8.19): the first two arcs in one octet, each other in base 128. */
function oid(text: string): Uint8Array {
  const [first = 0, second = 0, ...rest] = text.split(".").map(Number);
  const octets: number[] = [];
  for (const arc of [first * 40 + second, ...rest]) {
    const digits: number[] = [arc % 128];
    for (let high = Math.floor(arc / 128); high > 0; high = Math.floor(high / 128)) digits.unshift(0x80 | (high % 128));
    octets.push(...digits);
  }
  return der(OBJECT_ID, new Uint8Array(octets));
}

function ascii(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
