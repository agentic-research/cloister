### 2026-12 — No limit by address stands before the lease gate

- The vault's route asked a limit for each source address before it checked a
  lease. It asks none now. Refusing a certificate another authority signed costs
  the gateway less than twice what its 404 does, and callers that share an
  address shared its limit
  ([ADR-0053](docs/adr/0053-lease-gate-authority-resolution.md), amended
  2026-12-28). The vault holds each peer to a budget of its own, as before.
- A gateway others can reach wants a rate limit in front of it
  ([GETTING-STARTED §10](GETTING-STARTED.md#10-hardening-for-prod)).
