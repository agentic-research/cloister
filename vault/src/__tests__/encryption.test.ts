// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 cloister contributors
// Origin: agentic-research/notme (Apache-2.0); see ../NOTICE.

/**
 * encryption.test.ts — TDD tests for envelope encryption.
 *
 * Credential header values must be AES-GCM encrypted before storage.
 * KEK (key encryption key) derived from the bytes the vault's key source
 * gives. Per-credential DEK (data encryption key) generated and wrapped
 * alongside ciphertext.
 *
 * Threat model: CF holds disk encryption keys. App-level encryption
 * means a CF infrastructure compromise still can't read credentials.
 */

import { describe, expect, it, beforeAll } from "vitest";

async function getCrypto() {
  return import("../crypto.ts");
}

/** A key given as text: its UTF-8 bytes, as an env:// source gives them. */
const text = (s: string): Uint8Array => new TextEncoder().encode(s);

/**
 * A credential sealed with Node's own Web Crypto, apart from this module,
 * under the key HKDF-SHA256 derives from the UTF-8 bytes of `TEXT_KEY` with
 * the vault's salt and info: what the vault derived when it took its key as
 * text. Neither value is a secret.
 */
const TEXT_KEY = "compat-key-not-a-secret";
const SEALED_UNDER_TEXT_KEY = {
  wrappedDek: "mKjRTZlCYJ0ekDgWBBY6OCrNSaK3Cg2GLWoMSNFaHyOg61GDSWFZANUmek9FF6jrcG4I1joNhINXoq63",
  iv: "ynSN-i5G7Jw7Kqx0",
  ciphertext: "LQY5zuy_YoelMglO8vfxRJzvmnF02U6qPvI-gwdQApK7Iq5qhcwZPnCMgbzeFFCdqJAl6IY_Ug9HOnJRyhMA",
};

/** Bytes that are not UTF-8: a lone 0xff, a NUL, a broken two-byte sequence, a line feed. */
const NOT_UTF8 = Uint8Array.from([0xff, 0x00, 0xc3, 0x28, 0x0a]);

// ── Key derivation ─────────────────────────────────────────────────────────

describe("deriveKEK", () => {
  it("derives a 256-bit AES-GCM key from the key's bytes", async () => {
    const { deriveKEK } = await getCrypto();
    const kek = await deriveKEK(text("my-worker-secret-abc123"));

    expect(kek.type).toBe("secret");
    expect(kek.algorithm).toMatchObject({ name: "AES-GCM" });
    expect(kek.usages).toContain("wrapKey");
    expect(kek.usages).toContain("unwrapKey");
  });

  it("same secret produces same KEK (deterministic via encrypt/decrypt)", async () => {
    const { deriveKEK, encrypt, decrypt } = await getCrypto();
    const k1 = await deriveKEK(text("same-secret"));
    const k2 = await deriveKEK(text("same-secret"));

    // Encrypt with k1, decrypt with k2 — proves they're the same key
    const headers = { proof: "deterministic" };
    const sealed = await encrypt(headers, k1);
    const opened = await decrypt(sealed, k2);
    expect(opened).toEqual(headers);
  });

  it("different secrets produce different KEKs", async () => {
    const { deriveKEK, encrypt, decrypt } = await getCrypto();
    const k1 = await deriveKEK(text("secret-a"));
    const k2 = await deriveKEK(text("secret-b"));

    // Encrypt with k1, fail to decrypt with k2
    const sealed = await encrypt({ key: "val" }, k1);
    await expect(decrypt(sealed, k2)).rejects.toThrow();
  });

  it("a key given as text derives the key the vault derived when it took text", async () => {
    const { deriveKEK, decrypt } = await getCrypto();
    const kek = await deriveKEK(text(TEXT_KEY));
    expect(await decrypt(SEALED_UNDER_TEXT_KEY, kek)).toEqual({ credential: "compat-credential-not-a-secret" });
  });

  it("bytes that are not UTF-8 derive a key of their own, which their text's bytes do not", async () => {
    const { deriveKEK, encrypt, decrypt } = await getCrypto();
    const sealed = await encrypt({ key: "val" }, await deriveKEK(NOT_UTF8));
    expect(await decrypt(sealed, await deriveKEK(NOT_UTF8.slice()))).toEqual({ key: "val" });
    // What the vault derived from when it read the key as text: the bytes
    // decoded as UTF-8, each one that is not replaced, and encoded again.
    const decoded = text(new TextDecoder().decode(NOT_UTF8));
    expect(decoded).not.toEqual(NOT_UTF8);
    await expect(decrypt(sealed, await deriveKEK(decoded))).rejects.toThrow();
  });
});

// ── Whether a key unseals a credential ────────────────────────────────────

describe("unseals", () => {
  it("is true under the key the credential was sealed with", async () => {
    const { deriveKEK, encrypt, unseals } = await getCrypto();
    const kek = await deriveKEK(text("the-sealing-key"));
    expect(await unseals(await encrypt({ key: "val" }, kek), kek)).toBe(true);
    expect(await unseals(SEALED_UNDER_TEXT_KEY, await deriveKEK(text(TEXT_KEY)))).toBe(true);
  });

  it("is false under any other key", async () => {
    const { deriveKEK, encrypt, unseals } = await getCrypto();
    const sealed = await encrypt({ key: "val" }, await deriveKEK(text("the-sealing-key")));
    expect(await unseals(sealed, await deriveKEK(text("another-key")))).toBe(false);
    expect(await unseals(sealed, await deriveKEK(text("the-sealing-key\n")))).toBe(false);
  });

  it("is false for a wrapped key too short to hold its tag, which no key unseals", async () => {
    const { deriveKEK, unseals } = await getCrypto();
    // Twelve bytes of IV and one of wrapped key, base64url.
    const short = { ...SEALED_UNDER_TEXT_KEY, wrappedDek: "AAAAAAAAAAAAAAAAAA" };
    expect(await unseals(short, await deriveKEK(text(TEXT_KEY)))).toBe(false);
  });

  it("throws what is not a failed unwrap: a wrapped key that is not base64url", async () => {
    const { deriveKEK, unseals } = await getCrypto();
    const garbled = { ...SEALED_UNDER_TEXT_KEY, wrappedDek: "@@@@" };
    await expect(unseals(garbled, await deriveKEK(text(TEXT_KEY)))).rejects.toThrow();
  });

  it("opens no secret: a credential whose ciphertext is damaged still unseals", async () => {
    const { deriveKEK, unseals } = await getCrypto();
    const damaged = { ...SEALED_UNDER_TEXT_KEY, ciphertext: "AAAA" };
    expect(await unseals(damaged, await deriveKEK(text(TEXT_KEY)))).toBe(true);
  });
});

// ── Encrypt / decrypt roundtrip ────────────────────────────────────────────

describe("encrypt + decrypt", () => {
  let kek: CryptoKey;

  beforeAll(async () => {
    const { deriveKEK } = await getCrypto();
    kek = await deriveKEK(text("test-kek-secret"));
  });

  it("roundtrips a credential headers object", async () => {
    const { encrypt, decrypt } = await getCrypto();

    const headers = { apiKey: "sk-live-abc123", Authorization: "Bearer gh_token" };
    const sealed = await encrypt(headers, kek);
    const opened = await decrypt(sealed, kek);

    expect(opened).toEqual(headers);
  });

  it("produces different ciphertext each time (unique IV)", async () => {
    const { encrypt } = await getCrypto();

    const headers = { apiKey: "same-value" };
    const s1 = await encrypt(headers, kek);
    const s2 = await encrypt(headers, kek);

    // Sealed blobs must differ (different IV + different DEK)
    expect(s1).not.toEqual(s2);
  });

  it("fails to decrypt with wrong KEK", async () => {
    const { deriveKEK, encrypt, decrypt } = await getCrypto();

    const rightKek = await deriveKEK(text("right-secret"));
    const wrongKek = await deriveKEK(text("wrong-secret"));

    const headers = { apiKey: "secret" };
    const sealed = await encrypt(headers, rightKek);

    await expect(decrypt(sealed, wrongKek)).rejects.toThrow();
  });

  it("fails to decrypt tampered ciphertext", async () => {
    const { encrypt, decrypt } = await getCrypto();

    const headers = { apiKey: "secret" };
    const sealed = await encrypt(headers, kek);

    // Tamper with ciphertext
    const tampered = { ...sealed, ciphertext: sealed.ciphertext.slice(0, -4) + "AAAA" };
    await expect(decrypt(tampered, kek)).rejects.toThrow();
  });

  it("sealed blob contains no plaintext credential values", async () => {
    const { encrypt } = await getCrypto();

    const secret = "sk-live-SUPER-SECRET-KEY-12345";
    const headers = { apiKey: secret };
    const sealed = await encrypt(headers, kek);

    // Stringify the entire sealed object — the secret must not appear
    const json = JSON.stringify(sealed);
    expect(json).not.toContain(secret);
    expect(json).not.toContain("SUPER-SECRET");
  });

  it("handles empty headers", async () => {
    const { encrypt, decrypt } = await getCrypto();

    const sealed = await encrypt({}, kek);
    const opened = await decrypt(sealed, kek);
    expect(opened).toEqual({});
  });

  it("handles headers with special characters", async () => {
    const { encrypt, decrypt } = await getCrypto();

    const headers = {
      key: 'value with "quotes" and \\ backslashes',
      unicode: "emoji: \u{1F680} and \u{1F389}",
    };
    const sealed = await encrypt(headers, kek);
    const opened = await decrypt(sealed, kek);
    expect(opened).toEqual(headers);
  });
});

// ── Sealed blob structure ──────────────────────────────────────────────────

describe("sealed blob structure", () => {
  it("contains wrappedDek, iv, ciphertext — all base64url", async () => {
    const { deriveKEK, encrypt } = await getCrypto();
    const kek = await deriveKEK(text("test"));
    const sealed = await encrypt({ key: "val" }, kek);

    expect(typeof sealed.wrappedDek).toBe("string");
    expect(typeof sealed.iv).toBe("string");
    expect(typeof sealed.ciphertext).toBe("string");

    // All should be base64url (no +, /, or =)
    for (const field of [sealed.wrappedDek, sealed.iv, sealed.ciphertext]) {
      expect(field).toMatch(/^[A-Za-z0-9_-]+$/);
    }
  });
});
