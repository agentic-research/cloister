### 2026-12 — The harness shim holds each answer on `/mcp` to its receipt

- On `/mcp` the harness shim relays a 2xx answer once the receipt the gateway
  signs for it verifies, as a peer verifies one (RECEIPTS.md §2.2.1), against
  the key, epoch and fingerprint it is given: `HARNESS_SHIM_RECEIPT_KEY`,
  `HARNESS_SHIM_RECEIPT_EPOCH` and `HARNESS_SHIM_RECEIPT_ACTOR_FP`, read as the
  gateway reads its own receipt settings. It asks for the answer in the
  identity coding. A 2xx with no receipt, or one that fails, is answered
  `502 shim_receipt_refused`, and a shim given no key answers `/mcp` with
  `503 shim_receipt_key_unset`. A 3xx, 4xx or 5xx is relayed as it is, and the
  vault proxy's answers stream back as before.
- `cloister run` gives its shim the key, epoch and fingerprint of the run's
  authority, which signs the receipts of the run's gateway.
- The gateway's receipt emitter makes a signed 204 or 205 with a null body.
- ADR-0040 is amended, RECEIPTS.md's §2.6 status says so, and the shim's
  README says how to give a shim the gateway's key
  ([`src/harness-shim/README.md`](src/harness-shim/README.md#what-it-checks)).
