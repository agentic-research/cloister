### 2026-12 — The edge tells proxied upstreams their client's roots changed, after it answers

- **A route is handed the request's `waitUntil`** (`cloister-ca2582`). When a
  legacy client says its roots changed, the MCP edge answers 202 and then
  tells each upstream it proxies. It started those requests and handed them
  to nothing that keeps them running, so the runtime could cancel them once
  the client had its answer. The Worker's `fetch` now hands the router the
  request's execution context, and the router hands each route an object
  holding that context's `waitUntil` alone (`AfterAnswer`, `src/router.ts`),
  under which the edge tells each upstream.
  [ADR-0002](docs/adr/0002-edge-router-protocol-agnostic-backends.md) records
  the route interface's third argument, amended 2026-12-23, and
  [ARCHITECTURE.md](docs/ARCHITECTURE.md) states it.
