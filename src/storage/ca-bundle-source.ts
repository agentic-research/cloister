// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ca-bundle-source — the single seam that resolves the CA bundle a lease-gated
// route verifies against. Centralizes the dev-vs-prod bundle-source decision so
// every lease-gated route (mcp, oci-registry, disclosure, vault-proxy) shares
// one path instead of each re-deciding it inline. Per ADR-0042: dev relaxes the
// *source* of the trust anchor (a local dev master), never the per-request
// verification.
//
// First consolidation of the fragmented dev-gate story (cloister-d2db6d): axis
// C — "how the CA bundle is obtained" (fetch-notme-and-verify vs local-static) —
// lives in exactly one place, with axis B ("which anchor" — the pinned value).
// Axis A ("enforce auth?") is `resolveLeaseGate` (`src/routes/lease-gate.ts`,
// ADR-0053), which every lease-gated route reaches through `gateAndVerify`.

import { boundText, type CoreEnv } from "../core-env.ts";
import { CaUnavailableError, getCABundle, type BundleLedger, type CABundle } from "./ca-bundle-cache.ts";
import { notmeBundleFetcher } from "./notme-bundle-fetcher.ts";
import { canonicalDecimalValue } from "../wire/decimal.ts";

/**
 * Static dev CA bundle (ADR-0042). When `CLOISTER_MODE === "dev"` and
 * `DEV_CA_MASTER` is set, the lease verifier uses this instead of fetching +
 * signature-verifying a bundle from notme. The dev master is provided locally
 * by `task harness:dev`, so there is no fetch to MITM and no bundle signature
 * to check — but `verifyAndUpsertLease` still runs the FULL cert-chain +
 * Ed25519 request-sig + scope + replay pipeline against `keys[active]`. This
 * relaxes only the *source* of the trust anchor (local, ephemeral), never the
 * per-request verification (ADR-0042 safety rail). Returns null outside dev
 * mode, so production always takes the notme-fetch path.
 */
export function devCaBundle(env: CoreEnv): CABundle | null {
  if (env.CLOISTER_MODE !== "dev" || !env.DEV_CA_MASTER) return null;
  return {
    epoch: devCaEpoch(env),
    seqno: 1,
    keys: { active: env.DEV_CA_MASTER },
    keyId: "active",
    issuedAt: Math.floor(Date.now() / 1000),
    signature: "",
  };
}

/**
 * The dev bundle's epoch: `DEV_CA_EPOCH` read as `canonicalDecimalValue`
 * reads an integer, as `RECEIPT_EPOCH` is, or 1 when it is unset or empty.
 * One set any other way throws `CaUnavailableError`, which names the setting
 * and not its value, so the gate refuses each lease and records why
 * (ADR-0085).
 */
function devCaEpoch(env: CoreEnv): number {
  const text = boundText(env.DEV_CA_EPOCH);
  if (text === undefined) return 1;
  const epoch = canonicalDecimalValue(text);
  if (epoch === null) {
    throw new CaUnavailableError(
      "DEV_CA_EPOCH is set but is not a whole number written in decimal digits with no leading zero",
    );
  }
  return epoch;
}

/**
 * Resolve the CA bundle for lease verification. In dev (`CLOISTER_MODE=dev` +
 * `DEV_CA_MASTER`) returns the static dev bundle; otherwise fetches notme's
 * signed bundle, verifies it against `INTERLACE_ROOT_PUBKEY`, and takes none
 * older than one `ledger` holds from that root (`getCABundle`). Throws
 * `CaUnavailableError` (with a diagnostic reason) when unavailable.
 *
 * Callers reach this whenever the lease gate enforces (`resolveLeaseGate`),
 * which it does with no authority too, outside dev mode (ADR-0053 rule 5). The
 * fetch path verifies every bundle against the pinned `rootPubkey`.
 */
export async function resolveCABundle(env: CoreEnv, nowMs: number, ledger: BundleLedger): Promise<CABundle> {
  const dev = devCaBundle(env);
  if (dev) return dev;
  const rootPubkey = rootPublicKey(env);
  if (!rootPubkey) {
    // No trust anchor: neither a dev master nor a pinned root pubkey.
    // getCABundle refuses an empty key too; refusing here names what is
    // missing. This is how a gate that enforces with no authority (ADR-0053
    // rule 5) refuses every call.
    throw new CaUnavailableError(
      "no CA trust anchor: set INTERLACE_ROOT_PUBKEY (prod / notme-in-loop) " +
        "or CLOISTER_MODE=dev + DEV_CA_MASTER (turnkey dev)",
    );
  }
  return getCABundle(notmeBundleFetcher(env), nowMs, { rootPubkey, ledger });
}

/**
 * The root public key the lease gate pins (base64-standard), or undefined when
 * none is set. The disclosure route publishes it, and reads it here rather
 * than from `env` (lint:lease-gate-source).
 */
export function rootPublicKey(env: CoreEnv): string | undefined {
  return boundText(env.INTERLACE_ROOT_PUBKEY);
}
