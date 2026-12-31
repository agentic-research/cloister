// src/routes/vault-do-credential-store.ts — production `CredentialStore`
// impl that delegates to the existing `CredentialVault` DO.
//
// Per cloister-e26ea8 (D1 of the DO saga / cloister-d98db2). Pairs
// with ADR-0013 (slice-grant: plaintext stays inside DO) and ADR-0021
// (per-bundle keying via `idFromName(<bundleIdName>)`).
//
// `forward` hands the entire Request to vault DO's `proxyRequest`, which
// decrypts + injects + fetches upstream inside the DO, and returns what the
// call came to (`VaultOutcome`): the vault's own refusal (404, 429, 400) or
// the upstream's answer. A vault DO RPC throw is `unknown`: whether a request
// was sent is not known. The vault exposes no credential bytes over RPC, so
// the plaintext never leaves it (ADR-0013).
//
// Each call carries a lifeline: a stream `forward` never writes, which
// workerd breaks when the gateway's request ends, so the vault stops its
// request to the upstream when the caller goes away (ADR-0082, amended again
// 2026-12-23).
//
// Per-bundle keying: `env.VAULT_STORE.idFromName(...)` is called with the
// constructor's `bundleIdName`, so each name is a vault of its own
// (ADR-0021). The gateway's `vaultProxy` route declares the name, and it is
// "router" where the route declares none.

import type { Env } from "../types.ts";
import type { CredentialStore, DeclaredService } from "./vault-proxy-credential-store.ts";
import { errorResponse, type VaultOutcome } from "./vault-proxy.ts";

export interface VaultDoCredentialStoreDeps {
  /** Cloister env, must include `VAULT_STORE` binding for production use. */
  env: Env;
  /**
   * The string passed to `env.VAULT_STORE.idFromName(...)`: a bundle's
   * logical name (ADR-0021). Distinct names produce distinct DO
   * instances with independent storage, which is the per-bundle
   * isolation seam.
   */
  bundleIdName: string;
}

/**
 * Stable, non-cryptographic short fingerprint of a bundleIdName for
 * structured-log distinguishability. Per cloister-938b32 (C5 of
 * adversarial cycle 2026-06-22 / threat-model §13.7.6): the prior emit
 * dropped `bundleIdName` plaintext into the structured error log on
 * every decrypt-throw. Under a `VAULT_KEK_TENANT_SCOPED=0→1` rotation
 * that's a flood of plaintext bundle names visible to log-aggregator-
 * tier observers.
 *
 * FNV-1a 32-bit is sufficient because:
 *   - The threat is "log reader sees the bundle name in cleartext", not
 *     "attacker can reverse the hash" — a non-cryptographic stable hash
 *     is the right tool.
 *   - Operators with deploy-time access can precompute the same hash
 *     locally to match a fingerprint back to a known bundle when
 *     triaging.
 *   - Synchronous (no `crypto.subtle` await in the error path).
 */
function bundleIdFp(name: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * Redact `bundleIdName` if it appears inside an exception message — a
 * defensive belt-and-suspenders. Stub RPC errors from workerd don't
 * normally echo our constructor args back at us, but a custom upstream
 * error path could (e.g. "no DO with id-name 'alice-vault'"). One pass
 * `replaceAll` covers it without depending on the exact error shape.
 *
 * If `bundleIdName` is empty (shouldn't happen — assertSubjectFp-style
 * guard isn't present at the CredentialStore boundary) the redaction
 * collapses to the identity function rather than `replaceAll("","X")`
 * which would explode the string.
 */
function redactBundleId(message: string, bundleIdName: string): string {
  if (bundleIdName.length === 0) return message;
  return message.split(bundleIdName).join("<bundleIdName>");
}

/** The store that asks the vault `bundleIdName` names, or null where `env` binds no vault. */
export function vaultStore(env: Env, bundleIdName: string): CredentialStore | null {
  return env.VAULT_STORE ? new VaultDoCredentialStore({ env, bundleIdName }) : null;
}

export class VaultDoCredentialStore implements CredentialStore {
  private readonly env:          Env;
  private readonly bundleIdName: string;
  private readonly bundleIdFp:   string;

  constructor(deps: VaultDoCredentialStoreDeps) {
    this.env          = deps.env;
    this.bundleIdName = deps.bundleIdName;
    this.bundleIdFp   = bundleIdFp(deps.bundleIdName);
  }

  async forward(
    peerFp:    string,
    service:   string,
    callerSub: string,
    request:   Request,
    declared:  DeclaredService,
  ): Promise<VaultOutcome> {
    const ns = this.env.VAULT_STORE;
    if (!ns) {
      return {
        kind:     "refused",
        response: errorResponse(503, JSON.stringify({ error: "vault_unavailable" })),
      };
    }

    // The call's lifeline, which lasts as long as the gateway's request
    // whatever the vault answers: workerd breaks it when the request ends,
    // its caller gone or the answer read to its end, and the break stops
    // what the vault still has in flight for the call, which once the
    // answer has been read is nothing. So no outcome closes it, and a call
    // that fails ends the request with its 502.
    const lifeline = new TransformStream();
    try {
      const stub = ns.get(ns.idFromName(this.bundleIdName));
      return await stub.proxyRequest(peerFp, service, callerSub, request, declared, lifeline.readable);
    } catch (err) {
      // Obs O-OBS-4 (2026-05-18 cycle): bare catch {} dropped RPC
      // throw context entirely — vault DO outages were invisible to
      // operators internally even though the wire-side 502 was
      // visible to clients. Now we emit a structured error log
      // capturing the exception class + message so wrangler tail /
      // CF Workers Logs surface the failure for triage. The call's
      // outcome is `unknown`, which the wire writes as the constant
      // SHAPE_U_ERROR_BODY (no internal detail leaks to the caller).
      //
      // Bounded-cardinality fields only:
      // - service / bundleIdName: deploy-static identifiers
      // - error_class / error_message: from the caught exception
      //   (NOT the request body, NOT the caller's identity, NOT the
      //   credential bytes — those are all out of scope at this
      //   catch boundary anyway)
      const e = err instanceof Error ? err : new Error(String(err));
      // eslint-disable-next-line no-console -- intentional structured emit
      console.error(JSON.stringify({
        kind:            "error",
        source:          "cloister/credential-isolation/v1",
        location:        "VaultDoCredentialStore.forward",
        // bundleIdName plaintext omitted per cloister-938b32 (C5 /
        // §13.7.6). The fingerprint is the deploy-static join key for
        // operator triage; the plaintext is needless surface for log-
        // aggregator-tier observers, especially under VAULT_KEK_TENANT_
        // SCOPED rotation when every old-ciphertext decrypt throws.
        bundleIdFp:      this.bundleIdFp,
        service,
        error_class:     e.name,
        error_message:   redactBundleId(e.message, this.bundleIdName),
        bead:            "cloister-6e6bfb",
        c5_bead:         "cloister-938b32",
      }));
      return { kind: "unknown" };
    }
  }
}

