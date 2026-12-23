// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 cloister contributors
// Origin: agentic-research/notme (Apache-2.0); see ../NOTICE.

// AES-GCM envelope encryption for credential header values.
//
// Architecture:
//   KEK (key encryption key) — derived via HKDF from the bytes the vault's key
//                              source gives (vault/src/kek-source.ts).
//   DEK (data encryption key) — random AES-256-GCM key, generated per-encrypt.
//   Sealed blob = { wrappedDek, iv, ciphertext } — all base64url.
//
// The DEK encrypts the plaintext. The KEK wraps the DEK.
// Rotating the KEK means re-wrapping all DEKs (not re-encrypting data).
//
// Pure Web Crypto — no npm dependencies.

/** Sealed envelope: stored in DO SQLite instead of the plaintext record. */
export interface SealedCredential {
  /** AES-256-GCM DEK wrapped by the KEK (base64url). */
  wrappedDek: string;
  /** 96-bit IV for the AES-GCM encryption (base64url). */
  iv: string;
  /** AES-GCM ciphertext of the JSON-serialized record (base64url). The vault seals `{ credential, username? }` (ADR-0082). */
  ciphertext: string;
}

// ── KEK derivation ──────────────────────────────────────────────────────────

const HKDF_SALT = new TextEncoder().encode("notme-vault-kek-v1");
const HKDF_INFO = new TextEncoder().encode("credential-encryption");

/**
 * Derive a KEK from the key's bytes using HKDF-SHA256.
 * Deterministic: same bytes → same key. A key given as text is its UTF-8
 * bytes, which is what this derived from when it took text (ADR-0014,
 * amended 2026-12-23).
 */
export async function deriveKEK(secret: Uint8Array): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    secret,
    "HKDF",
    false,
    ["deriveKey"],
  );

  return crypto.subtle.deriveKey(
    { name: "HKDF", salt: HKDF_SALT, info: HKDF_INFO, hash: "SHA-256" },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false, // NOT extractable — key material never leaves Web Crypto
    ["wrapKey", "unwrapKey"],
  );
}

// ── Encrypt ─────────────────────────────────────────────────────────────────

/**
 * Seal a record of strings using envelope encryption. The vault seals a
 * credential's secret and optional username (ADR-0082 §3).
 *
 * 1. Generate a random AES-256-GCM DEK
 * 2. Encrypt the JSON-serialized record with the DEK
 * 3. Wrap the DEK with the KEK (AES-GCM key wrapping)
 * 4. Return { wrappedDek, iv, ciphertext } — all base64url
 */
export async function encrypt(
  record: Record<string, string>,
  kek: CryptoKey,
): Promise<SealedCredential> {
  // Generate random DEK. The cast is needed because subtle.generateKey's
  // return type is `CryptoKey | CryptoKeyPair` (depends on the algorithm
  // name, which TS can't narrow on); for symmetric AES-GCM it's always
  // CryptoKey.
  const dek = (await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    true, // extractable — we need to wrap it
    ["encrypt"],
  )) as CryptoKey;

  // Encrypt plaintext with DEK
  const iv = crypto.getRandomValues(new Uint8Array(12)); // 96-bit IV
  const plaintext = new TextEncoder().encode(JSON.stringify(record));
  const ciphertextBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    dek,
    plaintext,
  );

  // Wrap DEK with KEK
  const wrapIv = crypto.getRandomValues(new Uint8Array(12));
  const wrappedDekBuf = await crypto.subtle.wrapKey(
    "raw",
    dek,
    kek,
    { name: "AES-GCM", iv: wrapIv },
  );

  // Encode: prefix wrap IV to wrapped DEK so we can unwrap later
  const wrappedWithIv = new Uint8Array(12 + wrappedDekBuf.byteLength);
  wrappedWithIv.set(wrapIv, 0);
  wrappedWithIv.set(new Uint8Array(wrappedDekBuf), 12);

  return {
    wrappedDek: b64url(wrappedWithIv),
    iv: b64url(iv),
    ciphertext: b64url(new Uint8Array(ciphertextBuf)),
  };
}

// ── Decrypt ─────────────────────────────────────────────────────────────────

/**
 * Decrypt a sealed credential envelope.
 *
 * 1. Unwrap the DEK using the KEK
 * 2. Decrypt the ciphertext using the DEK + IV
 * 3. Parse the JSON record
 */
export async function decrypt(
  sealed: SealedCredential,
  kek: CryptoKey,
): Promise<Record<string, string>> {
  const dek = await unwrapDek(sealed, kek);
  const plainBuf = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: b64decode(sealed.iv) },
    dek,
    b64decode(sealed.ciphertext),
  );

  return JSON.parse(new TextDecoder().decode(plainBuf));
}

/**
 * Whether `kek` is the key `sealed` was sealed under. AES-GCM checks the
 * wrapped data key's tag, which fails under any other key, so this answers
 * without opening the record: the data key is unwrapped as a key no code can
 * read, and the ciphertext is not decrypted. Web Crypto fails an unwrap whose
 * tag does not hold with an `OperationError` and says nothing more, so that
 * is false; any other failure is thrown.
 */
export async function unseals(sealed: SealedCredential, kek: CryptoKey): Promise<boolean> {
  try {
    await unwrapDek(sealed, kek);
    return true;
  } catch (err) {
    if (err instanceof DOMException && err.name === "OperationError") return false;
    throw err;
  }
}

/** The data key `sealed` holds, unwrapped by `kek`: the wrap's IV is the first 12 bytes of `wrappedDek`. */
async function unwrapDek(sealed: SealedCredential, kek: CryptoKey): Promise<CryptoKey> {
  const wrappedWithIv = b64decode(sealed.wrappedDek);
  return crypto.subtle.unwrapKey(
    "raw",
    wrappedWithIv.slice(12),
    kek,
    { name: "AES-GCM", iv: wrappedWithIv.slice(0, 12) },
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );
}

// ── Helpers — base64url no-padding ───────────────────────────────────────────
//
// Inlined here on 2026-05-09 during the cloister-side lift (cloister-9ad9eb).
// Originally imported from notme's gen/ts/dpop module; cloister doesn't
// have a DPoP layer of its own yet (ADR-0010 phases 3+ wire the vault into
// the manifest, at which point identity flows through the lease layer per
// ADR-0007). Until then, vault library functions speak base64url directly
// and don't depend on any identity-shaped notme code.
//
// Equivalent to RFC 4648 §5 (base64url alphabet) without padding (§3.2).
// Pure browser/workerd primitives — no third-party dep.

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64decode(s: string): Uint8Array {
  const padded = s.replace(/-/g, "+").replace(/_/g, "/")
    + "===".slice((s.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
