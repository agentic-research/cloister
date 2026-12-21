// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 cloister contributors
// Origin: agentic-research/notme (Apache-2.0); see ../NOTICE.

// Credential vault — stores third-party API keys, proxies requests
// with identity-based scope checks. No secrets in pipelines.
//
// Identity: verified via notme shared SDK (bridge certs or DPoP tokens).
// Storage: injected interface (DO SQLite in prod, in-memory in tests).

import { upstreamBaseRefusal } from "./inject.ts";

/**
 * A stored credential for a named service: the secret itself, and the
 * upstream it may be sent to (ADR-0082 §3). How the secret is presented
 * upstream is the service's declared injection, applied by vault/src/inject.ts.
 */
export interface StoredCredential {
  /** The upstream base this credential is for. It is only ever sent there. */
  upstream: string;
  /** The secret (e.g. an API key). */
  credential: string;
  /** For `authorizationBasic`: the username. Absent means the service's name. */
  username?: string;
  /** Glob patterns for allowed subs (e.g. ["repo:org/venturi:*"]). */
  allowedSubs: string[];
}

/** Minimal storage interface — matches DO SQLite patterns. */
export interface VaultStorage {
  get(service: string): Promise<StoredCredential | null>;
  put(service: string, cred: StoredCredential): Promise<void>;
  delete(service: string): Promise<boolean>;
  list(): Promise<string[]>;
}

// ── CRUD ────────────────────────────────────────────────────────────────────

export async function storeCredential(
  storage: VaultStorage,
  service: string,
  cred: StoredCredential,
): Promise<void> {
  await storage.put(service, cred);
}

export async function getCredential(
  storage: VaultStorage,
  service: string,
): Promise<StoredCredential | null> {
  return storage.get(service);
}

export async function deleteCredential(
  storage: VaultStorage,
  service: string,
): Promise<boolean> {
  return storage.delete(service);
}

export async function listServices(
  storage: VaultStorage,
): Promise<string[]> {
  return storage.list();
}

// ── Validation ──────────────────────────────────────────────────────────────

/** Validate a service name — alphanumeric + hyphens + underscores only. No paths. */
export function validateServiceName(name: string): boolean {
  if (!name) return false;
  return /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name);
}

// ── Credential-payload size caps (cloister-21b5eb / dos-friend F4) ──────────
//
// Tight by design: a real credential is one secret well under 1 KiB. These
// caps catch the DoS-via-large-payload vector at the input boundary — without
// them, a single `putCredential` with a megabyte secret blocks the
// single-threaded vault DO on encrypt + SQL write while queueing every
// co-resident call. Validation runs *before* the write touches the DO
// (cheaper to reject).
//
// Numbers chosen as 10–100× typical headroom over real upstream APIs.
// If a legitimate caller ever needs to lift one, do it via a manifest
// declaration (per-service override) rather than by widening the global.

export const CREDENTIAL_LIMITS = {
  MAX_CREDENTIAL_BYTES:    8 * 1024,    // 8 KiB
  MAX_USERNAME_BYTES:      256,
  MAX_ALLOWED_SUBS_COUNT:  64,
  MAX_ALLOWED_SUB_BYTES:   512,
} as const;

/**
 * Validate the size + shape of a credential payload. Pure function;
 * caller decides what to do with the rejection (throw at the substrate
 * boundary, return a typed error to the user, etc.).
 *
 * Sizes are measured in UTF-8 bytes (TextEncoder), not code units —
 * matches what the encryption layer will actually serialize. A secret or
 * username holding a CR, LF or NUL is refused: credential-isolation/v1
 * forbids one in a stored credential, since a header strategy cannot carry it.
 *
 * The upstream a credential is stored for is held to what a declaration may
 * name (`upstreamBaseRefusal`, ./inject.ts). The vault sends a credential
 * only to the declared base that equals the one stored beside it (ADR-0082
 * §2), so a credential stored for a base no declaration can name would never
 * be sent, and is refused here, when it is stored.
 */
export function validateCredentialPayload(
  cred: { upstream: string; credential: string; username?: string; allowedSubs: string[] },
): { ok: true } | { ok: false; reason: string } {
  const subs = cred.allowedSubs ?? [];
  const enc = new TextEncoder();

  const refusal = upstreamBaseRefusal(cred.upstream);
  if (refusal !== null) return { ok: false, reason: `upstream ${refusal}` };

  const secret = secretRefusal(cred);
  if (secret !== null) return { ok: false, reason: secret };

  if (subs.length > CREDENTIAL_LIMITS.MAX_ALLOWED_SUBS_COUNT) {
    return { ok: false, reason: `too many allowedSubs (${subs.length} > ${CREDENTIAL_LIMITS.MAX_ALLOWED_SUBS_COUNT})` };
  }
  for (const s of subs) {
    const sBytes = enc.encode(s).byteLength;
    if (sBytes > CREDENTIAL_LIMITS.MAX_ALLOWED_SUB_BYTES) {
      return { ok: false, reason: `allowedSubs entry too long (${sBytes} > ${CREDENTIAL_LIMITS.MAX_ALLOWED_SUB_BYTES} bytes)` };
    }
  }
  return { ok: true };
}

/**
 * Why a secret and its username are not ones the vault holds, or null when
 * they are: the half of `validateCredentialPayload` that reads the secret. The
 * vault holds a secret to it twice, when it stores one and when it is about to
 * use one, so a secret it would refuse to store, stored before a rule or read
 * back damaged, is never carried (ADR-0082, amended 2026-12-21). A reason
 * names a rule and a size, never the value.
 */
export function secretRefusal(secret: { credential?: unknown; username?: unknown }): string | null {
  const enc = new TextEncoder();
  if (typeof secret.credential !== "string" || secret.credential.length === 0) {
    return "credential must be a non-empty string";
  }
  const cBytes = enc.encode(secret.credential).byteLength;
  if (cBytes > CREDENTIAL_LIMITS.MAX_CREDENTIAL_BYTES) {
    return `credential too long (${cBytes} > ${CREDENTIAL_LIMITS.MAX_CREDENTIAL_BYTES} bytes)`;
  }
  if (secret.username !== undefined) {
    if (typeof secret.username !== "string") return "username must be a string";
    const uBytes = enc.encode(secret.username).byteLength;
    if (uBytes > CREDENTIAL_LIMITS.MAX_USERNAME_BYTES) {
      return `username too long (${uBytes} > ${CREDENTIAL_LIMITS.MAX_USERNAME_BYTES} bytes)`;
    }
  }
  if (/[\r\n\0]/.test(secret.credential) || (secret.username !== undefined && /[\r\n\0]/.test(secret.username))) {
    return "credential and username must not contain CR, LF or NUL";
  }
  return null;
}

// ── Error responses — never leak credentials ────────────────────────────────

export function buildErrorResponse(
  type: string,
  sub: string,
  service: string,
  _cred: StoredCredential | null,
): { error: string; service: string } {
  // Deliberately ignores _cred to prevent accidental credential leakage.
  // The credential parameter exists so callers don't build their own error
  // messages that might include credential values.
  return { error: type, service };
}

// ── Access control ──────────────────────────────────────────────────────────

/** Check if a subject matches any of the allowed glob patterns. */
export function checkAccess(allowedSubs: string[], sub: string): boolean {
  // Reject subs with control characters (newlines, tabs, etc.)
  // Prevents injection of multi-line values that could bypass glob matching
  if (/[\x00-\x1f]/.test(sub)) return false;
  return allowedSubs.some((pattern) => globMatch(pattern, sub));
}

/** Simple glob matching — supports * as wildcard segment. No regex (ReDoS-safe). */
function globMatch(pattern: string, value: string): boolean {
  if (pattern === "*") return true;
  if (!pattern.includes("*")) return pattern === value;

  // Split on * and match segments sequentially (no regex, no backtracking)
  const segments = pattern.split("*");
  let pos = 0;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === "") continue;

    if (i === 0) {
      // First segment must match at the start
      if (!value.startsWith(seg)) return false;
      pos = seg.length;
    } else if (i === segments.length - 1) {
      // Last segment must match at the end
      if (!value.endsWith(seg)) return false;
      // Ensure no overlap with earlier matches
      if (value.length - seg.length < pos) return false;
    } else {
      // Middle segments: find next occurrence after current position
      const idx = value.indexOf(seg, pos);
      if (idx === -1) return false;
      pos = idx + seg.length;
    }
  }

  return true;
}
