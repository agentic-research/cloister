### 2026-12 — The stores hold no test hook

- A test makes any store's write fail at its table (`refuseRows`,
  `test/helpers/refuse-rows.ts`), so what it runs is what a deployment runs.
  The blob store's and the bead store's fault hooks are gone, with
  `BLOB_PUT_FAULT_DIGEST`.
- `BeadStore.writeBead` throws when it does not write the bead's row, as the
  other two stores' writes do, and returns nothing: `WriteBeadResult` is
  gone. What `bead_create` answers is unchanged.
- The gateway's code names no global object: `globalThis` and `self` are
  refused in it (`lint/test/gateway-globals.test.mjs`), and what the platform
  provides is read by its own name.

Threat model §13.4.
