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
// A stored credential's key: `(peerFp, service)`, the composite key of the
// vault's `credentials` table (cloister-26546a / `(subject_fp, service)`).
//
// Spec: leyline-schema-spec/credential-isolation/v1/
// ADR: docs/adr/0024-credential-isolation-capability.md

import type { Injection } from "../../vault/src/inject.ts";
import type { VaultOutcome } from "./vault-proxy.ts";
import type { VaultService } from "./vault-service.ts";

/**
 * What the declaration says of the service a call is for, and the path the
 * route parsed (ADR-0082 §2). The route hands it to the vault, which applies
 * it to the credential. `credentialBinding` is the declaration's own field,
 * handed on with the rest of its row: no code makes a binding's name
 * (ADR-0090 §8).
 */
export interface DeclaredService extends Omit<VaultService, "name"> {
  /** The service's declared injection strategy. */
  injection: Injection;
  /** The callers the service admits, whom the vault lets use the credential `credentialBinding` names. Left out, none. */
  defaultAllowedSubs?: readonly string[];
  /** The path after `/vault/proxy/<service>`, as the route parsed it: "" or "/…". */
  upstreamPath: string;
}

export interface CredentialStore {
  /**
   * Make the caller's request with the service's credential, as `declared`
   * says: the one its `credentialBinding` names, or, where it names none, the
   * one stored for `(peerFp, service)`.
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
