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
import { rootPublicKeyBytes } from "./bundle-canonical.ts";
import { CaUnavailableError, getCABundle, type BundleLedger, type CABundle } from "./ca-bundle-cache.ts";
import { notmeBundleFetcher } from "./notme-bundle-fetcher.ts";
import { base64Decode, base64Encode } from "../wire/base64.ts";
import { canonicalDecimalValue } from "../wire/decimal.ts";

/** The length of an Ed25519 public key, in bytes (RFC 8032 §5.1.5). */
const ED25519_PUBLIC_KEY_BYTES = 32;

/**
 * The dev authority (ADR-0042): the master the lease gate trusts in dev mode
 * in place of notme's bundle, and the epoch its certificates carry. A run
 * gives it its authority's (cli/lib/harness/dev-authority.mjs).
 */
export interface DevCa {
  /** The master's raw Ed25519 public key, 32 bytes: `DEV_CA_MASTER`. */
  readonly master: Uint8Array;
  /** The epoch its certificates carry: `DEV_CA_EPOCH`. */
  readonly epoch: number;
}

/**
 * The dev authority when `CLOISTER_MODE` is `dev` and `DEV_CA_MASTER` is set,
 * and null otherwise, so production never reads either. This is the one
 * reading of the two settings: the gate's bundle (`devCaBundle`), the key the
 * disclosure header names (`certificateAuthorityKey`) and a run's published
 * actor (`runAuthority`, `src/routes/receipt-emitter.ts`) take them from it.
 * `DEV_CA_MASTER` is read as the lease check reads a bundle's key, as base64
 * (`base64Decode`), and must be an Ed25519 public key's 32 bytes. A setting
 * written any other way throws `CaUnavailableError`, which names the setting
 * and not its value, so the gate refuses each lease and records why
 * (ADR-0085).
 */
export function devCa(env: CoreEnv): DevCa | null {
  const text = boundText(env.DEV_CA_MASTER);
  if (env.CLOISTER_MODE !== "dev" || text === undefined) return null;
  return { master: devCaMaster(text), epoch: devCaEpoch(env) };
}

/**
 * Static dev CA bundle (ADR-0042). When `CLOISTER_MODE === "dev"` and
 * `DEV_CA_MASTER` is set, the lease verifier uses this instead of fetching +
 * signature-verifying a bundle from notme. The dev master is provided locally
 * by `task harness:dev`, so there is no fetch to MITM and no bundle signature
 * to check — but `verifyAndUpsertLease` still runs the FULL cert-chain +
 * Ed25519 request-sig + scope + replay pipeline against `keys[active]`. This
 * relaxes only the *source* of the trust anchor (local, ephemeral), never the
 * per-request verification (ADR-0042 safety rail). Returns null outside dev
 * mode, so production always takes the notme-fetch path. Its key is written
 * in base64 (RFC 4648 §4), as notme writes a bundle's keys.
 */
export function devCaBundle(env: CoreEnv): CABundle | null {
  const ca = devCa(env);
  if (ca === null) return null;
  return {
    epoch: ca.epoch,
    seqno: 1,
    keys: { active: base64Encode(ca.master) },
    keyId: "active",
    issuedAt: Math.floor(Date.now() / 1000),
    signature: "",
  };
}

/**
 * The dev master's bytes: `text` read as base64, as `base64Decode` reads it,
 * when it is an Ed25519 public key's 32 bytes. Otherwise throws
 * `CaUnavailableError` naming the setting and not its value.
 */
function devCaMaster(text: string): Uint8Array {
  let master: Uint8Array;
  try {
    master = base64Decode(text);
  } catch (error) {
    // `atob` refuses text that is no base64 with a DOMException.
    if (error instanceof DOMException) {
      throw new CaUnavailableError("DEV_CA_MASTER is set but is not base64 (RFC 4648 §4)");
    }
    throw error;
  }
  if (master.length !== ED25519_PUBLIC_KEY_BYTES) {
    throw new CaUnavailableError(
      `DEV_CA_MASTER is set but is ${master.length} bytes, and an Ed25519 public key is ${ED25519_PUBLIC_KEY_BYTES}`,
    );
  }
  return master;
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
 * signed bundle, takes it when it is that of the root key
 * `INTERLACE_ROOT_PUBKEY` pins, and takes none older than one `ledger` holds
 * from that root (`getCABundle`). Throws `CaUnavailableError` (with a
 * diagnostic reason) when unavailable.
 *
 * Callers reach this whenever the lease gate enforces (`resolveLeaseGate`),
 * which it does with no authority too, outside dev mode (ADR-0053 rule 5). The
 * fetch path holds every bundle to the pinned root key.
 */
export async function resolveCABundle(env: CoreEnv, nowMs: number, ledger: BundleLedger): Promise<CABundle> {
  const dev = devCaBundle(env);
  if (dev) return dev;
  const root = rootPublicKey(env);
  if (root === null) {
    // No trust anchor: neither a dev master nor a pinned root pubkey.
    // getCABundle refuses an empty key too; refusing here names what is
    // missing. This is how a gate that enforces with no authority (ADR-0053
    // rule 5) refuses every call.
    throw new CaUnavailableError(
      "no CA trust anchor: set INTERLACE_ROOT_PUBKEY (prod / notme-in-loop) " +
        "or CLOISTER_MODE=dev + DEV_CA_MASTER (turnkey dev)",
    );
  }
  return getCABundle(notmeBundleFetcher(env), nowMs, { root, ledger });
}

/**
 * The root public key the lease gate pins, or null when none is set: the bytes
 * `rootPublicKeyBytes` reads, read here rather than from `env`
 * (lint:lease-gate-source). A setting that writes no key throws
 * `CaUnavailableError`, which names the setting and not its value, so the gate
 * refuses each lease before it asks notme and records why (ADR-0085).
 */
function rootPublicKey(env: CoreEnv): Uint8Array | null {
  const text = boundText(env.INTERLACE_ROOT_PUBKEY);
  if (text === undefined) return null;
  try {
    return rootPublicKeyBytes(text);
  } catch (error) {
    if (error instanceof RangeError) throw new CaUnavailableError(`INTERLACE_ROOT_PUBKEY is refused: ${error.message}`);
    throw error;
  }
}

/**
 * The key the lease gate verifies a certificate chain under, which the
 * disclosure header names. A verifier compares it with the master key it
 * holds and takes no key from the page (interlace-spec 0.2.0-draft
 * DISCLOSURE.md §5). It is the dev master in dev
 * mode with `DEV_CA_MASTER` set, and otherwise the pinned root, which is the
 * active key of every bundle the gate takes (`bundleRootProblem`). It is
 * written in base64 (RFC 4648 §4), as the header is (interlace-spec 0.1.0
 * §5.1), however the setting writes it. Undefined when the gate has neither, as
 * it has when it is off.
 */
export function certificateAuthorityKey(env: CoreEnv): string | undefined {
  const key = devCa(env)?.master ?? rootPublicKey(env);
  return key === null ? undefined : base64Encode(key);
}
