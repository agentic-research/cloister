### 2026-12 — The guides and the gateway's comments say when the lease gate is off, and the guides' calls carry a lease

- **The gate is off only in dev mode with no authority** (`CLOISTER_MODE=dev`,
  and neither `DEV_CA_MASTER` nor `INTERLACE_ROOT_PUBKEY`;
  [ADR-0053](docs/adr/0053-lease-gate-authority-resolution.md)). The getting
  started guide, the pod and secure-ops deployment guides, the tenant pages,
  the threat model and the comments of the routes the gate guards said that
  leaving `INTERLACE_ROOT_PUBKEY` unset turns it off. In every other mode the
  gate enforces, and with no authority it refuses every call (`-32005`, CA
  bundle unavailable).
- **The guides' `/mcp` calls carry a lease.** They go through the harness shim
  at `127.0.0.1:8799`, which signs each request it forwards, and the guide says
  what an unsigned call to the gateway answers: 401 with `-32001`, or 503 with
  `-32005` while the gateway has no CA bundle to check a lease against.
- **Each route's refusal with no authority outside dev mode is tested**:
  `/mcp` answers 503 with `-32005`, disclosure its constant-time 404 for a peer
  with rows, and a registry write 401 `DENIED`, storing nothing. Core's
  guarantee that every call across a boundary is authenticated cites the three
  (`lint:guarantees`).
