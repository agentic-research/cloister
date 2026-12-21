### 2026-12 — The README says what cloister does, and the MCP client guide sends a lease

- `README.md` described cloister in general terms. It now says what each part
  does and how to use it: each command and what it writes or starts, how
  `inspect` reads what you already deploy, a cluster's declaration and what
  holds each connection, the gateway's routes and which of them take a lease,
  a coding agent's run step by step, the install, what is not built yet, and
  where each part lives.
- `docs/integration/mcp-client.md` said a lease is checked only when
  `INTERLACE_ROOT_PUBKEY` is set, and that a client sends `X-Interlace-Lease`.
  Since [ADR-0053](docs/adr/0053-lease-gate-authority-resolution.md) every call
  carries a lease, in the four `Signet` headers. The guide now says so, points
  a client that cannot sign at the harness shim, names the backend kinds the
  registry lists as the code names them (`mcpProxy`, not `httpForward`), and
  drops a failure row for a table the TrustStore creates whenever it starts.
- `docs/RUNNING.md` cited a bead that does not exist.
