### 2026-12 — The threat model says what the lease and disclosure seams ship

- §3's pipeline is the one the gateway runs (`gateAndVerify`), and §6.2, §7
  and §9 open with a callout dated 2026-12-22 that says what ships, above
  their rows as first written, as the model asks of a material update. §11
  holds the state of rows T.2, D.1, M.1 and M.3, and adds D.6
  ([threat model](docs/security/threat-model.md)).
- `TrustStore.fetch` answers 405 to every HTTP method, which
  `test/trust-store.test.ts` now holds (§11 row T.2).
