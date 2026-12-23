### 2026-12 — `/mcp` serves POST alone: every other method is answered 405

- **`GET /mcp` is answered 405, with `Allow: POST`** (`cloister-ca2582`). It
  answered with an event stream whose first event was a JSON-RPC response
  that answered no request, and which carried nothing after it but keep-alive
  comments. The gateway sends no message a client did not ask for, so it
  offers no stream: on 2026-07-28 `subscriptions/listen` replaces the GET
  endpoint, and the gateway serves neither. Every method but POST gets the
  same 405, whose `Allow` header names the one `/mcp` serves.
  [ADR-0015](docs/adr/0015-mcp-spec-alignment.md) records it, amended
  2026-12-23, and [ARCHITECTURE.md](docs/ARCHITECTURE.md) states it.
