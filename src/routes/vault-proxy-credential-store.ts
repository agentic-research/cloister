// src/routes/vault-proxy-credential-store.ts — credential-store seam
// for the cloister/credential-isolation/v1 route, and for a backend that names
// a vault service (ADR-0092).
//
// The route hands a call it admits to the store, which holds the credential
// and makes the request: core's port, which each driver provides. The workerd
// driver's is the vault's Durable Object (`VaultDoCredentialStore`,
// vault-do-credential-store.ts), so a credential's plaintext never leaves the
// vault's trust boundary (ADR-0013). The store is the one path a credential
// takes: no store hands a credential to the route (ADR-0082, amended
// 2026-12-23).
//
// A stored credential's key: `(peerFp, service)`, the composite key of the
// vault's `credentials` table (cloister-26546a / `(subject_fp, service)`).
//
// Spec: leyline-schema-spec/credential-isolation/v1/
// ADR: docs/adr/0024-credential-isolation-capability.md

import type { CredentialedService, VaultOutcome } from "./vault-proxy.ts";

/**
 * What the declaration says of the service a call is for, and the path
 * beneath its base (ADR-0082 §2). The caller hands it to the vault, which
 * applies it to the credential. `credentialBinding` is the declaration's own
 * field, handed on with the rest of its row: no code makes a binding's name
 * (ADR-0090 §8). By the route, `defaultAllowedSubs` is the declaration's too;
 * a backend that names the service is its one caller (ADR-0092).
 */
export interface DeclaredService extends Omit<CredentialedService, "name"> {
  /** The path beneath the service's base: "" or "/…". The route's is the one after `/vault/proxy/<service>`, as it parsed it. */
  upstreamPath: string;
}

export interface CredentialStore {
  /**
   * Make the caller's request with the service's credential, as `declared`
   * says: the one its `credentialBinding` names, or, where it names none, the
   * one stored for `(peerFp, service)`. `callerSub` is who `declared` is asked
   * to admit, and `peerFp` whose budget and rate the call spends.
   * Returns what the call came to (`VaultOutcome`): the vault's refusal, the
   * upstream's answer, or that no answer came. The route writes the wire's
   * response and the call's receipt from it.
   */
  forward(
    peerFp: string,
    service: string,
    callerSub: string,
    request: Request,
    declared: DeclaredService,
  ): Promise<VaultOutcome>;
}
