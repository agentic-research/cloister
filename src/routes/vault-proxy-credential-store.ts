// src/routes/vault-proxy-credential-store.ts — credential-store seam
// for the cloister/credential-isolation/v1 route.
//
// The route hands a call it admits to the store, which holds the credential
// and makes the request: core's port, which each driver provides. The workerd
// driver's is the vault's Durable Object (`VaultDoCredentialStore`,
// vault-do-credential-store.ts), so a credential's plaintext never leaves the
// vault's trust boundary (ADR-0013). The store is the one path a credential
// takes: no store hands a credential to the route (ADR-0082, amended
// 2026-12-23).
//
// Key: `(peerFp, service)`, the composite key of the vault's `credentials`
// table (cloister-26546a / `(subject_fp, service)`).
//
// Spec: leyline-schema-spec/credential-isolation/v1/
// ADR: docs/adr/0024-credential-isolation-capability.md

import type { DeclaredService } from "../../vault/src/inject.ts";
import type { VaultOutcome } from "./vault-proxy.ts";

export interface CredentialStore {
  /**
   * Make the caller's request with the credential stored for
   * `(peerFp, service)`, as `declared` says (ADR-0082 §2): the service's
   * injection, its upstream base, the parsed path and its declared rate.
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
