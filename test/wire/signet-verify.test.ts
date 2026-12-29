/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { assert, describe, expect, it } from "vitest";
import { makeRootKey, type RootKey } from "../helpers/ca-bundle.ts";
import { tbsCertificate } from "../helpers/lease-cert.ts";
import { otherEncodings } from "../helpers/other-encodings.ts";
import signWasm from "../../rs/target/llo-wasm/leyline_sign.wasm";
import { certificate } from "../../src/wire/certificate.ts";
import { _parseClaimsJson, pathClaims, verifyCertChain, type SignetWasmExports } from "../../src/wire/signet-verify.ts";
import {
  CERT_ADMIN_B64,
  CERT_CRITICAL_UNKNOWN_EXT_B64,
  CERT_FULL_B64,
  CERT_MINIMAL_B64,
  CERT_NONCRITICAL_UNKNOWN_EXT_B64,
  CERT_WRONG_MASTER_B64,
  EPHEMERAL_PUBKEY_B64,
  MASTER_PUBKEY_B64,
  NOT_AFTER,
  NOT_BEFORE,
} from "./fixtures/cert-chain.ts";
import {
  NOTME_DIRECT_SIGNING_CERT_B64,
  NOTME_ROOT_PUBKEY_B64,
} from "./fixtures/notme-direct-signing.ts";

/** base64url (no padding) decode — for fixture material. */
function b64uDecode(s: string): Uint8Array {
  const padded = s.replace(/-/g, "+").replace(/_/g, "/")
    + "===".slice((s.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** A certificate over `tbs`, which `authority` signs. */
async function signedBy(authority: RootKey, tbs: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  return certificate(tbs, new Uint8Array(await crypto.subtle.sign("Ed25519", authority.privateKey, tbs)));
}

/** The wasm the gateway calls, in an instance of this file's own. */
const wasm = new WebAssembly.Instance(signWasm).exports as unknown as SignetWasmExports;

// ── verifyCertChain (cloister-bd7770 / 9d49eb) ───────────────────────────
//
// Fixtures in test/wire/fixtures/cert-chain.ts were minted by the
// `gen-fixture` example from a fixed RNG seed, so the same byte
// sequences are reproducible across runs. The generator (and its
// mint helpers) moved to LLO with the leyline-sign consolidation
// (cloister-8f4d3f); regen path is now upstream once LLO ports the
// example.
//
// What these tests cover:
//   1. Happy path: full cert (all Interlace OIDs) round-trips claims
//      shape + values match the fixture.
//   2. Happy path: minimal cert (no extensions) returns claims with
//      undefined optional fields.
//   3. Wrong-master rejection (cert + mismatched master pubkey).
//   4. Cert minted by a different master against the right master.
//   5. Garbage / truncated / empty cert DER → all rejected.
//   6. Master pubkey wrong length (TS-side guard, never hits wasm).
//   7. Claims longer than the wasm's output buffer → rejected.
//   8. A certificate written any other way, or changed at any bit →
//      rejected, before the wasm reads it.

describe("verifyCertChain", () => {
  const masterPubkey = b64uDecode(MASTER_PUBKEY_B64);

  it("happy path: full cert with all Interlace extensions returns expected claims", async () => {
    const cert = b64uDecode(CERT_FULL_B64);
    const result = await verifyCertChain(cert, masterPubkey);

    assert(result.ok);

    expect(Array.from(result.claims.ephemeralPubkey))
      .toEqual(Array.from(b64uDecode(EPHEMERAL_PUBKEY_B64)));
    expect(result.claims.notBefore).toBe(NOT_BEFORE);
    expect(result.claims.notAfter).toBe(NOT_AFTER);
    expect(result.claims.epoch).toBe(7);
    expect(result.claims.peerFp).toBe("sha256:abc123def456");
    expect(result.claims.scope).toBe("bead_create:/repos/foo");
  });

  it("happy path: admin proof cert carries wildcard scope", async () => {
    const cert = b64uDecode(CERT_ADMIN_B64);
    const result = await verifyCertChain(cert, masterPubkey);

    assert(result.ok);

    expect(result.claims.epoch).toBe(7);
    expect(result.claims.peerFp).toBe("sha256:abc123def456");
    expect(result.claims.scope).toBe("*");
  });

  it("happy path: minimal cert (no Interlace extensions) returns claims with undefined optionals", async () => {
    const cert = b64uDecode(CERT_MINIMAL_B64);
    const result = await verifyCertChain(cert, masterPubkey);

    assert(result.ok);

    expect(Array.from(result.claims.ephemeralPubkey))
      .toEqual(Array.from(b64uDecode(EPHEMERAL_PUBKEY_B64)));
    expect(result.claims.notBefore).toBe(NOT_BEFORE);
    expect(result.claims.notAfter).toBe(NOT_AFTER);
    expect(result.claims.epoch).toBeUndefined();
    expect(result.claims.peerFp).toBeUndefined();
    expect(result.claims.scope).toBeUndefined();
  });

  it("full cert minted before v0.7.6 carries no confinementDigest (absent stays undefined)", async () => {
    // The golden CERT_FULL fixture predates the OID …1.7 extension, so a
    // real verified cert without a `cd` claim must leave confinementDigest
    // undefined — the fail-open-on-optionality half of cloister-c80953.
    const cert = b64uDecode(CERT_FULL_B64);
    const result = await verifyCertChain(cert, masterPubkey);

    assert(result.ok);
    expect(result.claims.confinementDigest).toBeUndefined();
  });

  it("rejects cert when master pubkey doesn't match the issuer", async () => {
    const cert = b64uDecode(CERT_FULL_B64);
    const wrongMaster = new Uint8Array(32).fill(0xAA);
    const result = await verifyCertChain(cert, wrongMaster);

    expect(result).toEqual({ ok: false, reason: "the master key did not sign it" });
  });

  it("rejects cert minted by a different master against the canonical master", async () => {
    const cert = b64uDecode(CERT_WRONG_MASTER_B64);
    const result = await verifyCertChain(cert, masterPubkey);

    expect(result).toEqual({ ok: false, reason: "the master key did not sign it" });
  });

  // A certificate's digest names it (the replay ledger's row, the lease
  // chain, an attestation), so its bytes are the ones its authority made
  // (ADR-0007, amended 2026-12-26).
  it("takes a certificate only as its authority wrote it: no other encoding of LLO's golden certificate", async () => {
    const cert = b64uDecode(CERT_FULL_B64);
    expect(await verifyCertChain(cert, masterPubkey)).toMatchObject({ ok: true });

    const forms = otherEncodings(cert);
    expect(forms.length).toBeGreaterThan(100);
    const taken: string[] = [];
    for (const { what, bytes } of forms) if ((await verifyCertChain(bytes, masterPubkey)).ok) taken.push(what);
    expect(taken).toEqual([]);
  });

  it("refuses a certificate changed at any bit, cut short at any length, or with a byte after it", async () => {
    const cert = b64uDecode(CERT_FULL_B64);
    const taken: string[] = [];
    const ask = async (what: string, bytes: Uint8Array) => {
      if ((await verifyCertChain(bytes, masterPubkey)).ok) taken.push(what);
    };
    for (let at = 0; at < cert.length; at++) {
      await ask(`its first ${at} bytes`, cert.subarray(0, at));
      for (let bit = 0; bit < 8; bit++) {
        const changed = cert.slice();
        changed[at]! ^= 1 << bit;
        await ask(`bit ${bit} of byte ${at}`, changed);
      }
    }
    await ask("a byte after it", Uint8Array.of(...cert, 0));
    expect(taken).toEqual([]);
  });

  // A certificate says what kind of key it carries (RFC 5280 §4.1.2.7), and the
  // lease check reads its key as the Ed25519 one a request is signed with.
  it("refuses a certificate its authority signed whose own key is said to be another kind than Ed25519", async () => {
    const authority = await makeRootKey();
    const key = b64uDecode(EPHEMERAL_PUBKEY_B64);
    const tbs = tbsCertificate({ scope: "*" }, key);
    expect(await verifyCertChain(await signedBy(authority, tbs), authority.publicKey)).toMatchObject({ ok: true });

    // The last octet of the algorithm the key is for, before the key's own
    // three octets of header: 1.3.101.112 is Ed25519, 1.3.101.110 X25519 (RFC 8410 §3).
    const at = tbs.findIndex((_, i) => key.every((byte, k) => tbs[i + k] === byte)) - 4;
    expect(tbs[at]).toBe(112);
    const forX25519 = tbs.slice();
    forX25519[at] = 110;
    expect(await verifyCertChain(await signedBy(authority, forX25519), authority.publicKey))
      .toEqual({ ok: false, reason: "parse, sig, profile, or buffer" });
  });

  it("rejects garbage cert bytes", async () => {
    const result = await verifyCertChain(
      new Uint8Array([0xDE, 0xAD, 0xBE, 0xEF]),
      masterPubkey,
    );
    expect(result).toEqual({ ok: false, reason: "not an Ed25519 certificate written in DER" });
  });

  it("rejects truncated cert (valid DER prefix, payload cut off)", async () => {
    const cert = b64uDecode(CERT_FULL_B64);
    const truncated = cert.slice(0, 32);
    const result = await verifyCertChain(truncated, masterPubkey);
    expect(result.ok).toBe(false);
  });

  it("rejects empty cert", async () => {
    const result = await verifyCertChain(new Uint8Array(0), masterPubkey);
    expect(result.ok).toBe(false);
  });

  it("rejects tampered cert (single byte flipped in signature region)", async () => {
    const cert = b64uDecode(CERT_FULL_B64);
    const tampered = new Uint8Array(cert);
    // Flip a byte near the end — that's where the trailing Ed25519
    // signature lives, so this is a clean signature-mismatch path.
    tampered[tampered.length - 5] ^= 0xFF;
    const result = await verifyCertChain(tampered, masterPubkey);
    expect(result.ok).toBe(false);
  });

  it("rejects master pubkey of wrong length (TS-side guard, never reaches wasm)", async () => {
    const tooShort = await verifyCertChain(b64uDecode(CERT_FULL_B64), new Uint8Array(16));
    assert(!tooShort.ok);
    expect(tooShort.reason).toMatch(/master pubkey must be 32 bytes/i);

    const tooLong = await verifyCertChain(b64uDecode(CERT_FULL_B64), new Uint8Array(64));
    assert(!tooLong.ok);
    expect(tooLong.reason).toMatch(/master pubkey must be 32 bytes/i);
  });

  // The claims come out of the wasm through a buffer of 1,024 bytes.
  it("refuses a certificate whose claims are longer than the wasm is given room for, and takes the longest that fits", async () => {
    const authority = await makeRootKey();
    const key = b64uDecode(EPHEMERAL_PUBKEY_B64);
    const withScope = (scope: string) => signedBy(authority, tbsCertificate({ scope }, key));
    const shortest = pathClaims(wasm, await withScope("s"), authority.publicKey, 1);
    assert(shortest !== undefined);

    const longest = "s".repeat(1024 - shortest.length + 1);
    expect(await verifyCertChain(await withScope(longest), authority.publicKey)).toMatchObject({ ok: true, claims: { scope: longest } });
    expect(await verifyCertChain(await withScope(`${longest}s`), authority.publicKey))
      .toEqual({ ok: false, reason: "parse, sig, profile, or buffer" });
  });

  // cloister-bc42d9 / LLO v0.21 `leyline_verify_cert_path` expected_profile=1.
  // A real notme Signet-profile cert, signed by the anchor passed in, is
  // REFUSED: its `.1.5`/`.1.6` carry authMethod and a peer binding, which an
  // Interlace reader would take as peer fingerprint and lease scope.
  it("refuses a Signet-profile cert signed by the very anchor it is checked against", async () => {
    const signetCert = b64uDecode(NOTME_DIRECT_SIGNING_CERT_B64);
    const notmeRoot = b64uDecode(NOTME_ROOT_PUBKEY_B64);
    const result = await verifyCertChain(signetCert, notmeRoot);
    // The wasm's refusal: the anchor's signature over it verified.
    expect(result).toEqual({ ok: false, reason: "parse, sig, profile, or buffer" });
  });

  // The refusal above must be the PROFILE binding, not a signature or parse
  // failure — otherwise the test passes against an anchor-mismatch bug. The
  // same bytes through the same call with "either profile" (code 0) verify,
  // and report the Signet profile.
  it("the same Signet cert verifies with profile 0, so the refusal is the profile binding", () => {
    const signetCert = b64uDecode(NOTME_DIRECT_SIGNING_CERT_B64);
    const notmeRoot = b64uDecode(NOTME_ROOT_PUBKEY_B64);
    const profileOf = (asked: number): unknown => {
      const json = pathClaims(wasm, signetCert, notmeRoot, asked);
      return json === undefined ? "refused" : (JSON.parse(json) as Record<string, unknown>)["pr"];
    };
    // An unknown code (3) fails rather than meaning "either".
    expect([0, 1, 2, 3].map(profileOf)).toEqual(["signet", "refused", "signet", "refused"]);
  });

  it("rejects cert with critical unknown extension (RFC 5280 §4.2 / cloister-c71977)", async () => {
    const cert = b64uDecode(CERT_CRITICAL_UNKNOWN_EXT_B64);
    const result = await verifyCertChain(cert, masterPubkey);
    expect(result).toEqual({ ok: false, reason: "parse, sig, profile, or buffer" });
  });

  it("accepts cert with non-critical unknown extension (RFC 5280 says MAY ignore)", async () => {
    const cert = b64uDecode(CERT_NONCRITICAL_UNKNOWN_EXT_B64);
    const result = await verifyCertChain(cert, masterPubkey);
    assert(result.ok);
    // The cert was minted with epoch=7 + peer_fp + scope, same as
    // mint_test_cert_with_extra_ext defaults. Sanity check at least one.
    expect(result.claims.epoch).toBe(7);
  });

  // Each call copies the certificate and the key into the wasm's memory and has
  // room made there for the claims, and the gateway's instance lasts as long as
  // its isolate. Wasm memory grows a page of 64 KiB at a time, so there are
  // enough calls here that the smallest of the three, left behind by each,
  // would fill one.
  it("a call leaves the wasm's memory no larger than it found it, whether the certificate is taken or refused", () => {
    const cert = b64uDecode(CERT_FULL_B64);
    const garbage = new Uint8Array(64);
    expect(pathClaims(wasm, cert, masterPubkey, 1)).toBeDefined();
    const held = wasm.memory.buffer.byteLength;
    for (let i = 0; i < 100; i++) expect(pathClaims(wasm, cert, masterPubkey, 1)).toBeDefined();
    for (let i = 0; i < 5_000; i++) if (pathClaims(wasm, garbage, masterPubkey, 1) !== undefined) assert.fail("garbage was taken");
    expect(wasm.memory.buffer.byteLength).toBe(held);
  });
});

// ── confinementDigest ("cd") claim parsing (cloister-c80953) ─────────────
//
// The LLO v0.7.6 wasm emits `"cd":"<base64url-nopad>"` (32-byte BLAKE3-256 of
// the §6-canonical ConfinementManifest, OID 1.3.6.1.4.1.99999.1.7). The wasm
// already length-checks the DER OctetString; these unit tests exercise the
// TS-side re-assertion in `_parseClaimsJson` directly, since the golden cert
// fixtures predate the extension (the fixture generator lives upstream in LLO).

/** base64url (no padding) encode — inverse of the fixture `b64uDecode`. */
function b64uEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

describe("_parseClaimsJson — epk (the ephemeral key) claim", () => {
  const claims = { nb: NOT_BEFORE, na: NOT_AFTER };

  it("reads the key's 32 bytes, which the wasm writes in base64url", () => {
    const key = new Uint8Array(32).fill(0xfb);
    const result = _parseClaimsJson(JSON.stringify({ ...claims, epk: b64uEncode(key) }));
    expect(result.ok && result.claims.ephemeralPubkey).toEqual(key);
  });

  it("refuses one that writes no Ed25519 public key, saying why and not the text", () => {
    for (const [epk, reason] of [
      ["bad*base64*chars", "claims epk is not base64 (RFC 4648 §4 or §5)"],
      [b64uEncode(new Uint8Array(31)), "claims epk is 31 bytes, and an Ed25519 public key is 32"],
      [b64uEncode(new Uint8Array(33)), "claims epk is 33 bytes, and an Ed25519 public key is 32"],
    ]) {
      expect(_parseClaimsJson(JSON.stringify({ ...claims, epk })), epk).toEqual({ ok: false, reason });
    }
  });
});

describe("_parseClaimsJson — cd (confinementDigest) claim", () => {
  // A minimal well-formed claims object the wasm would emit: epk is a valid
  // 32-byte base64url pubkey (reuse the fixture), plus the required nb/na.
  const baseClaims = { epk: EPHEMERAL_PUBKEY_B64, nb: NOT_BEFORE, na: NOT_AFTER };
  const digest32 = new Uint8Array(32).map((_, i) => (i * 7 + 3) & 0xff);

  it("parses a valid 32-byte cd into confinementDigest", () => {
    const json = JSON.stringify({ ...baseClaims, cd: b64uEncode(digest32) });
    const result = _parseClaimsJson(json);

    assert(result.ok);
    expect(result.claims.confinementDigest).toBeDefined();
    expect(Array.from(result.claims.confinementDigest!)).toEqual(Array.from(digest32));
  });

  it("leaves confinementDigest undefined when cd is absent", () => {
    const result = _parseClaimsJson(JSON.stringify(baseClaims));
    assert(result.ok);
    expect(result.claims.confinementDigest).toBeUndefined();
  });

  it("hard-rejects a cd whose length is not 32 bytes", () => {
    const digest16 = new Uint8Array(16).fill(0xab);
    const json = JSON.stringify({ ...baseClaims, cd: b64uEncode(digest16) });
    const result = _parseClaimsJson(json);

    assert(!result.ok);
    expect(result.reason).toMatch(/cd wrong length/i);
  });

  it("rejects a cd that is not valid base64url", () => {
    const json = JSON.stringify({ ...baseClaims, cd: "bad*base64*chars" });
    const result = _parseClaimsJson(json);

    assert(!result.ok);
    expect(result.reason).toMatch(/cd not valid base64url/i);
  });

  it("hard-rejects a present-but-non-string cd (fail-closed on presence)", () => {
    // A `cd` key that is present but not a string is a malformed claim, not an
    // absent one — reject rather than silently drop the commitment. Absence
    // (no `cd` key) stays legacy-compat, covered above.
    const json = JSON.stringify({ ...baseClaims, cd: 12345 });
    const result = _parseClaimsJson(json);

    assert(!result.ok);
    expect(result.reason).toMatch(/cd present but not a string/i);
  });
});
