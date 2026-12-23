// SPDX-License-Identifier: AGPL-3.0-or-later
//
// bundle-token-verify — the CLOISTER-OWNED pieces of the ADR-0047 bundle→vault
// decision. The cryptographic verify (token EdDSA sig + ES256 DPoP proof + RFC
// 7638 cnf.jkt binding) now lives in the vendored notme SDK
// (`@agentic-research/dpop`, `verifyDPoPToken`) — cloister no longer hand-rolls
// it (cloister-0ae913: the hand-rolled path was Ed25519-only and could not verify
// notme's ES256/EC-minted tokens). What stays here are the two policy helpers
// `authenticateBundleRequest` composes over that verify: scope-grant matching and
// the vault subject_fp derivation.

import { hexEncode } from "../wire/hex.ts";
import { covers, readScope, type Scope } from "./lease-scope.ts";

/**
 * The lease scopes an OAuth `scope` claim grants. The claim is scope-tokens
 * one space apart (RFC 6749 §3.3; notme writes it with `scopes.join(" ")`),
 * and each is read by the lease scope grammar (interlace-spec 0.2.0-draft
 * SCOPES.md §2), which is the one reading of a scope the gateway has. A
 * token the grammar does not read is another vocabulary's (`openid`), and
 * grants no lease scope.
 */
export function grantedScopes(claim: string): readonly Scope[] {
  return claim.split(" ").flatMap((token) => {
    const read = readScope(token);
    return read.ok ? [read.scope] : [];
  });
}

/**
 * Does the `granted` scope claim cover `needed`: does one of the scopes it
 * grants cover it (SCOPES.md §3)? `vault:proxy:*` covers
 * `vault:proxy:anthropic`. The bare admin `"*"` is refused before this, in
 * `authenticateBundleRequest`.
 */
export function scopeGrants(granted: string, needed: Scope): boolean {
  return grantedScopes(granted).some((scope) => covers(scope, needed));
}

/** `sha256:<first-12-bytes-hex>` of the verified sub — the vault's subject_fp shape. */
export async function deriveSubjectFp(sub: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sub)));
  return `sha256:${hexEncode(digest.slice(0, 12))}`;
}
