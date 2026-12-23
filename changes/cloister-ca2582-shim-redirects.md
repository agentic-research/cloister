### 2026-12 — The harness shim follows no redirect

- A 3xx the gateway answers with, an upstream's that the vault relays among
  them, is the answer the shim relays to the harness, with its `Location` as
  written, and the harness's client may follow it itself. The shim's request
  sets `redirect: "manual"`, as the vault's request to an upstream does.
- ADR-0040 is amended, and the shim's README says so
  ([`src/harness-shim/README.md`](src/harness-shim/README.md#what-it-forwards)).
