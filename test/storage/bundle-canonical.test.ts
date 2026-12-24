/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { describe, expect, it } from "vitest";
import vectors from "../../interlace-spec/0.1.0/test-vectors/ca-bundle.json";
import {
  bundleCanonical,
  bundleKey,
  bundleRootProblem,
  previousKeyId,
  rootAnchor,
  rootPublicKeyBytes,
} from "../../src/storage/bundle-canonical.ts";
import type { CABundle } from "../../src/storage/ca-bundle-cache.ts";
import { base64Decode, base64Encode, base64UrlEncode } from "../../src/wire/base64.ts";
import { hexDecode, hexEncode } from "../../src/wire/hex.ts";
import { makeRootKey, signedBundle, type RootKey, type UnsignedBundle } from "../helpers/ca-bundle.ts";

// ── Helpers ──────────────────────────────────────────────────────────────

const SAMPLE_KEY_B64 = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="; // 32 bytes
const SAMPLE_KEY2_B64 = "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8="; // 32 bytes

/** 32 bytes whose base64 holds `+` and `/`, so the two alphabets write them differently. */
const BOTH_ALPHABETS = new Uint8Array(32).fill(0xFB);

function fixtureBundle(): UnsignedBundle {
  return {
    epoch:    7,
    seqno:    1,
    keys:     { active: SAMPLE_KEY_B64 },
    keyId:    "active",
    issuedAt: 1_700_000_050,
  };
}

// ── bundleCanonical: byte-stability ──────────────────────────────────────

describe("bundleCanonical", () => {
  it("writes the bytes the spec's vectors give (interlace-spec 0.1.0 §1.3, test-vectors/ca-bundle.json)", () => {
    const suffix = "_b64_std";
    for (const { name, inputs, expected_cbor_canonical_hex, expected_cbor_canonical_len } of vectors.vectors) {
      // The vector's `keys` names each key id with how its value is written.
      const keys = Object.fromEntries(Object.entries(inputs.keys).map(([named, text]) => {
        if (!named.endsWith(suffix) || text === undefined) throw new Error(`${name}: ${named} is no base64 key`);
        return [named.slice(0, -suffix.length), text];
      }));
      const bytes = bundleCanonical({
        epoch: inputs.epoch, seqno: inputs.seqno, keys, keyId: inputs.keyId, prevKeyId: inputs.prevKeyId,
        issuedAt: inputs.issuedAt_unix_sec, signature: "",
      });
      expect(hexEncode(bytes), name).toBe(expected_cbor_canonical_hex);
      expect(bytes.length, name).toBe(expected_cbor_canonical_len);
    }
    expect(vectors.vectors.map(({ inputs }) => inputs.prevKeyId)).toEqual(["master-k0", ""]);
  });

  it("produces deterministic bytes (same input -> same output)", () => {
    const a = bundleCanonical({ ...fixtureBundle(), signature: "" });
    const b = bundleCanonical({ ...fixtureBundle(), signature: "" });
    expect(Array.from(a)).toEqual(Array.from(b));
  });

  it("excludes the signature field from the canonical bytes", () => {
    const noSig = bundleCanonical({ ...fixtureBundle(), signature: "" });
    const withSig = bundleCanonical({ ...fixtureBundle(), signature: "tampered" });
    expect(Array.from(noSig)).toEqual(Array.from(withSig));
  });

  it("changes when epoch changes", () => {
    const a = bundleCanonical({ ...fixtureBundle(), signature: "" });
    const b = bundleCanonical({ ...fixtureBundle(), epoch: 8, signature: "" });
    expect(Array.from(a)).not.toEqual(Array.from(b));
  });

  it("changes when keys map changes (different key bytes)", () => {
    const a = bundleCanonical({ ...fixtureBundle(), signature: "" });
    const b = bundleCanonical({
      ...fixtureBundle(),
      keys: { active: SAMPLE_KEY2_B64 },
      signature: "",
    });
    expect(Array.from(a)).not.toEqual(Array.from(b));
  });

  it("normalizes string-key order in the keys map (RFC 8949 §4.2)", () => {
    // Same set of keys, different insertion order — same canonical bytes.
    const a = bundleCanonical({
      ...fixtureBundle(),
      keys: { aaa: SAMPLE_KEY_B64, bbb: SAMPLE_KEY2_B64 },
      keyId: "aaa",
      signature: "",
    });
    const b = bundleCanonical({
      ...fixtureBundle(),
      keys: { bbb: SAMPLE_KEY2_B64, aaa: SAMPLE_KEY_B64 },
      keyId: "aaa",
      signature: "",
    });
    expect(Array.from(a)).toEqual(Array.from(b));
  });

  it("treats undefined prevKeyId as empty string (matches signet's Go side)", () => {
    const noPrev = bundleCanonical({ ...fixtureBundle(), signature: "" });
    const emptyPrev = bundleCanonical({
      ...fixtureBundle(),
      prevKeyId: "",
      signature: "",
    });
    expect(Array.from(noPrev)).toEqual(Array.from(emptyPrev));
  });
});

// ── A bundle's keys ──────────────────────────────────────────────────────

describe("bundleKey", () => {
  it("is the text a key id names, and undefined for one the bundle lists none by, the names an object answers for among them", () => {
    const bundle: CABundle = { ...fixtureBundle(), signature: "" };
    expect(bundleKey(bundle, "active")).toBe(SAMPLE_KEY_B64);
    for (const kid of ["", "next", "constructor", "toString", "__proto__"]) expect(bundleKey(bundle, kid), kid).toBeUndefined();
  });
});

describe("previousKeyId", () => {
  it("is the id the bundle names, and undefined when it names none or an empty one (interlace-spec 0.1.0 §1.2)", () => {
    const bundle: CABundle = { ...fixtureBundle(), signature: "" };
    expect(previousKeyId({ ...bundle, prevKeyId: "old" })).toBe("old");
    expect(previousKeyId(bundle)).toBeUndefined();
    expect(previousKeyId({ ...bundle, prevKeyId: "" })).toBeUndefined();
  });
});

// ── bundleRootProblem: the bundle is the pinned root's ───────────────────
//
// interlace-spec 0.1.0 §1.3: a verifier holds the cluster's master key, takes
// a bundle whose active key is that key, compared as bytes, and checks the
// bundle's signature under it (ADR-0007, amended 2026-12-24).

describe("bundleRootProblem", () => {
  const NO_ACTIVE_KEY = "it lists no key by its keyId, so it names no active key";
  const NOT_BASE64 = "a key it lists, or its signature, is not base64 (RFC 4648 §4)";
  const NOT_SIGNED = "its signature does not verify under its active key, the root key the gateway pins";
  /** Why a gateway that pins `pinned` refuses a bundle whose active key is `active`: each named by its text's first characters. */
  const notActive = (active: RootKey, pinned: RootKey) =>
    `its active key, ${active.publicKeyB64.slice(0, 12)}…, is not the root key the gateway pins, ` +
    `${pinned.publicKeyB64.slice(0, 12)}…: INTERLACE_ROOT_PUBKEY must be the authority's current master key`;

  it("takes a bundle whose active key is the root and which the root signed", async () => {
    const root = await makeRootKey();
    expect(await bundleRootProblem(await signedBundle(root), root.publicKey)).toBeNull();
  });

  it("takes one that lists the key before it too, while a rotation is in flight", async () => {
    const root = await makeRootKey();
    const before = await makeRootKey();
    const bundle = await signedBundle(root, {
      keys: { next: root.publicKeyB64, old: before.publicKeyB64 }, keyId: "next", prevKeyId: "old",
    });
    expect(await bundleRootProblem(bundle, root.publicKey)).toBeNull();
    // A gateway that pins the key before it needs the new one: the bundle's
    // active key is no longer its root, whatever else the bundle lists.
    expect(await bundleRootProblem(bundle, before.publicKey)).toBe(notActive(root, before));
  });

  it("refuses a bundle whose active key is another, whether the root signed it or the other did, naming both", async () => {
    const root = await makeRootKey();
    const other = await makeRootKey();
    for (const signer of [root, other]) {
      const bundle = await signedBundle(signer, { keys: { active: other.publicKeyB64 } });
      expect(await bundleRootProblem(bundle, root.publicKey)).toBe(notActive(other, root));
    }
  });

  it("refuses a bundle that names the root its active key and that another key signed", async () => {
    const root = await makeRootKey();
    const bundle = await signedBundle(await makeRootKey(), { keys: { active: root.publicKeyB64 } });
    expect(await bundleRootProblem(bundle, root.publicKey)).toBe(NOT_SIGNED);
  });

  it("refuses a bundle whose signed fields changed after the root signed it", async () => {
    const root = await makeRootKey();
    const signed = await signedBundle(root);
    const changes: Array<Partial<CABundle>> = [
      { epoch: signed.epoch + 1 },
      { seqno: signed.seqno + 1 },
      { issuedAt: signed.issuedAt + 1 },
      { prevKeyId: "active" },
      { keys: { ...signed.keys, old: SAMPLE_KEY2_B64 } },
      { keys: { renamed: root.publicKeyB64 }, keyId: "renamed" },
    ];
    for (const change of changes) {
      expect(await bundleRootProblem({ ...signed, ...change }, root.publicKey), JSON.stringify(change)).toBe(NOT_SIGNED);
    }
  });

  it("refuses a changed signature, and one that is not 64 bytes", async () => {
    const root = await makeRootKey();
    const signed = await signedBundle(root);
    const flipped = base64Decode(signed.signature);
    flipped[0] = flipped[0]! ^ 0xFF;
    for (const signature of [flipped, flipped.subarray(1), new Uint8Array(0)]) {
      expect(await bundleRootProblem({ ...signed, signature: base64Encode(signature) }, root.publicKey)).toBe(NOT_SIGNED);
    }
  });

  it("refuses a bundle whose keyId names no key it lists, the names an object answers for among them", async () => {
    const root = await makeRootKey();
    for (const keyId of ["", "next", "constructor", "toString", "__proto__"]) {
      expect(await bundleRootProblem(await signedBundle(root, { keyId }), root.publicKey), keyId).toBe(NO_ACTIVE_KEY);
    }
  });

  // §1.2 writes a bundle's keys and its signature in base64 (RFC 4648 §4), and
  // they are read so wherever the gateway reads one, whatever bytes the text
  // would write in another alphabet.
  it("refuses a key or a signature written any way but base64, base64url among them", async () => {
    const root = await makeRootKey();
    const signed = await signedBundle(root, { keys: { active: root.publicKeyB64, old: base64Encode(BOTH_ALPHABETS) } });
    expect(await bundleRootProblem(signed, root.publicKey)).toBeNull();
    const listed = { ...signed, keys: { ...signed.keys, old: base64UrlEncode(BOTH_ALPHABETS) } };
    expect(await bundleRootProblem(listed, root.publicKey)).toBe(NOT_BASE64);
    expect(await bundleRootProblem({ ...signed, keys: { active: "not!base64" } }, root.publicKey)).toBe(NOT_BASE64);

    // A signature whose base64 holds a character base64url writes otherwise.
    let inBoth = signed;
    for (let seqno = 2; !/[+/]/.test(inBoth.signature); seqno++) inBoth = await signedBundle(root, { seqno });
    expect(await bundleRootProblem(inBoth, root.publicKey)).toBeNull();
    for (const signature of [base64UrlEncode(base64Decode(inBoth.signature)), "not!base64"]) {
      expect(await bundleRootProblem({ ...inBoth, signature }, root.publicKey), signature).toBe(NOT_BASE64);
    }
  });

  it("compares the active key by its bytes, not its text", async () => {
    // RFC 4648 §3.5: the last character of 32 bytes' base64 carries two bits
    // a decoder drops, so four texts write one key.
    const root = await makeRootKey();
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const last = root.publicKeyB64.at(-2)!;
    const another = `${root.publicKeyB64.slice(0, -2)}${alphabet[alphabet.indexOf(last) + 1]!}=`;
    expect(another).not.toBe(root.publicKeyB64);
    expect(await bundleRootProblem(await signedBundle(root, { keys: { active: another } }), root.publicKey)).toBeNull();
  });

  it("takes a bundle the root signed with no prevKeyId when it is given an empty one: the two have one signed form", async () => {
    const root = await makeRootKey();
    const signed = await signedBundle(root);
    expect(Object.hasOwn(signed, "prevKeyId")).toBe(false);
    const given = { ...signed, prevKeyId: "" };
    expect(await bundleRootProblem(given, root.publicKey)).toBeNull();
    expect(previousKeyId(given)).toBeUndefined();
  });
});

// ── The pinned root's text ───────────────────────────────────────────────

describe("rootPublicKeyBytes", () => {
  it("reads the key's 32 bytes from base64 or base64url, padded or not", () => {
    const standard = base64Encode(BOTH_ALPHABETS);
    const url = base64UrlEncode(BOTH_ALPHABETS);
    const texts = [standard, standard.replace(/=+$/, () => ""), url, `${url}=`];
    expect(new Set(texts).size).toBe(4);
    for (const text of texts) expect(rootPublicKeyBytes(text), text).toEqual(BOTH_ALPHABETS);
  });

  it("throws, saying why and never the text, on text that is no root key", () => {
    const notBase64 = new RangeError("the root public key is not base64 (RFC 4648 §4 or §5)");
    const ofLength = (n: number) => new RangeError(`the root public key is ${n} bytes, and an Ed25519 public key is 32`);
    const cases: Array<[string, RangeError]> = [
      ["not!base64", notBase64],
      ["ed25519:AAAA", notBase64],
      ["", ofLength(0)],
      [base64Encode(new Uint8Array(31)), ofLength(31)],
      [base64Encode(new Uint8Array(33)), ofLength(33)],
      ["ab".repeat(32), ofLength(48)], // the key in hex
    ];
    for (const [text, thrown] of cases) expect(() => rootPublicKeyBytes(text), text).toThrow(thrown);
  });
});

describe("rootAnchor", () => {
  // RFC 8032 §7.1 TEST 1's public key, and its SubjectPublicKeyInfo as RFC
  // 8410 §4 writes it: SEQUENCE { SEQUENCE { OID 1.3.101.112 }, BIT STRING
  // { the key } }, with no parameters, the bytes signet's tests write for a
  // key too (signet `pkg/sigid/canonical_kid_test.go`).
  const KEY_HEX = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
  const SPKI_HEX = `302a300506032b6570032100${KEY_HEX}`;

  it("names a root by the SHA-256 of its key's SubjectPublicKeyInfo, as signet names a pinned root's state", async () => {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", hexDecode(SPKI_HEX) as BufferSource));
    expect(await rootAnchor(hexDecode(KEY_HEX))).toBe(`root-spki-sha256:${hexEncode(digest)}`);
  });

  it("names two roots apart", async () => {
    const a = await makeRootKey();
    const b = await makeRootKey();
    expect(await rootAnchor(a.publicKey)).not.toBe(await rootAnchor(b.publicKey));
  });
});
