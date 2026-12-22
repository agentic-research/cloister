### 2026-12 — A lease-gated route reads its body up to a bound

- The MCP edge, the token endpoint and the OCI registry read a request's
  body once, before its lease is checked, and no more of it than a bound
  (`boundedBody`, `src/wire/bounded-body.ts`): the edge 4 MiB and the token
  endpoint 100 KiB, the bounds the MCP TypeScript SDK holds the same reads
  to, and the registry its `maxBlobBytes`. A `Content-Length` over the bound
  is refused before a byte is read
  ([ADR-0053](docs/adr/0053-lease-gate-authority-resolution.md), amended).
- A body over the bound is answered 413: at the edge as the SDK's transport
  answers it (JSON-RPC `-32000`, `id` null), at the token endpoint
  `invalid_request`, at the registry `SIZE_INVALID`. The registry reads a
  push once, before the gate, and the gate verifies the bytes it stores.
- The threat model's §13.7.6 says what the bounds hold, and §11 adds rows
  L.18 and W.12 ([threat model](docs/security/threat-model.md)).
