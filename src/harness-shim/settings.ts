// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The variables the shim reads its settings from (./index.ts). A run starts
// its shim with each of them as the run has it and with none of the
// operator's (`launchSession`, cli/lib/harness/launch.mjs): the shim a run
// starts serves that run, as the run sets it.

export const SHIM_SETTINGS = {
  /** Cloister's origin, which the shim forwards each request to. */
  cloisterBaseUrl: "CLOISTER_BASE_URL",
  /**
   * The surfaces of the gateway the shim forwards a request to: `mcp`, `vault`
   * and `oci`, each at most once, with a comma between two; `mcp,vault` when
   * unset.
   */
  surfaces: "HARNESS_SHIM_SURFACES",
  /** The loopback port the shim listens on. */
  port: "HARNESS_SHIM_PORT",
  /** Set (to any text) to carry the harness's own Authorization on to the vault proxy, in audit mode. */
  preserveAuth: "HARNESS_SHIM_PRESERVE_AUTH",
  /** The program the shim asks for each certificate, when no run started it. */
  certificateCommand: "HARNESS_SHIM_CERTIFICATE_COMMAND",
  /**
   * The public key the gateway signs its receipts with, the base64 of its 32
   * bytes. The shim forwards a request to `/mcp`, and one of a push to the
   * registry, only with it.
   */
  receiptKey: "HARNESS_SHIM_RECEIPT_KEY",
  /** The epoch the gateway signs its receipts at, in decimal digits; 1 when unset. */
  receiptEpoch: "HARNESS_SHIM_RECEIPT_EPOCH",
  /** The fingerprint of the actor each receipt names, as the gateway publishes it: `sha256:` and 64 lowercase hex digits; the key's own when unset. */
  receiptActorFp: "HARNESS_SHIM_RECEIPT_ACTOR_FP",
  /**
   * The absolute path of the file the shim keeps each receipt it verifies in,
   * with what the receipt commits to; unset, it keeps none.
   */
  receiptLog: "HARNESS_SHIM_RECEIPT_LOG",
} as const;
