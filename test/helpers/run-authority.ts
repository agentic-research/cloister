// What a run gives its gateway of its authority (cli/lib/harness/launch.mjs
// `runVariables`; ADR-0042, amended 2026-12-23 and 2026-12-24): where the
// authority's signer listens and the token it knows the gateway by, its
// master, its epoch, and when the run made it. The master here is a public key
// of the test's, which signs nothing: a route that publishes the run's
// authority reads it, and none verifies a signature by it.

import type { Env } from "../../src/types.ts";
import { base64Encode } from "../../src/wire/base64.ts";
import { hexEncode } from "../../src/wire/hex.ts";

/** The run's master public key: 32 bytes, as an Ed25519 public key is. */
export const RUN_MASTER = Uint8Array.from({ length: 32 }, (_, i) => 0x40 + i);

/** The epoch the run's authority signs at. */
export const RUN_EPOCH = 5;

/** When the run made its authority, in Unix milliseconds. */
export const RUN_ISSUED_AT_MS = 1_700_000_000_123;

/** `base` as a run gives its gateway it, with `more` over the run's variables. */
export function inRun(base: Env, more: Record<string, unknown> = {}): Env {
  return Object.assign({}, base, {
    CLOISTER_MODE: "dev",
    DEV_RECEIPT_SIGNER: "http://127.0.0.1:4100",
    DEV_RECEIPT_SIGNER_TOKEN: "fixture-not-a-token",
    DEV_CA_MASTER: base64Encode(RUN_MASTER),
    DEV_CA_EPOCH: String(RUN_EPOCH),
    DEV_CA_ISSUED_AT_MS: String(RUN_ISSUED_AT_MS),
  }, more) as Env;
}

/** The fingerprint a run's gateway publishes for RUN_MASTER: `sha256:` and the hex of its SHA-256. */
export async function runFingerprint(): Promise<string> {
  return `sha256:${hexEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", RUN_MASTER)))}`;
}

/**
 * Run's variables that name no authority. Each row is what is wrong, the
 * values over a run's that make it so, and the type and message of the error
 * the gateway reads them with, which names the setting and never its value.
 */
export const MISCONFIGURED_RUNS: ReadonlyArray<readonly [string, Readonly<Record<string, string | undefined>>, string, string]> = [
  ["no master", { DEV_CA_MASTER: undefined }, "ReceiptConfigError",
    "DEV_RECEIPT_SIGNER is set and DEV_CA_MASTER, the master of the run's authority, is not"],
  ["a master that is no key", { DEV_CA_MASTER: "bm90LWEta2V5" }, "CaUnavailableError",
    "DEV_CA_MASTER is set but is 9 bytes, and an Ed25519 public key is 32"],
  ["an epoch written another way", { DEV_CA_EPOCH: "05" }, "CaUnavailableError",
    "DEV_CA_EPOCH is set but is not a whole number written in decimal digits with no leading zero"],
  ["no time the authority was made", { DEV_CA_ISSUED_AT_MS: undefined }, "ReceiptConfigError",
    "DEV_RECEIPT_SIGNER is set and DEV_CA_ISSUED_AT_MS, when the run made its authority, is not"],
  ["an empty time", { DEV_CA_ISSUED_AT_MS: "" }, "ReceiptConfigError",
    "DEV_RECEIPT_SIGNER is set and DEV_CA_ISSUED_AT_MS, when the run made its authority, is not"],
  ["a time written another way", { DEV_CA_ISSUED_AT_MS: "01700000000123" }, "ReceiptConfigError",
    "DEV_CA_ISSUED_AT_MS is set but is not a whole number written in decimal digits with no leading zero"],
];
