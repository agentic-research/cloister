### 2026-12 — The harness shim forwards a request to the gateway's MCP edge and vault proxy alone

- The shim forwards a request on `/mcp` or a path beneath `/vault/proxy/`,
  the paths `src/manifest/route-paths.ts` writes and the gateway's routes
  read, and answers any other path itself with 404
  (`shim_not_a_surface`), and a target that is not a path with 400
  (`shim_not_a_path`), before it asks for a certificate.
- It reads a request's target onto the gateway's origin with the URL parser,
  and signs the URL it sends: the origin, then the path and the query as
  Node's fetch writes them on the request line.
- `CLOISTER_BASE_URL` names the gateway's origin, read with the URL parser: a
  value with a path, a query, a fragment, a username or a password stops the
  shim, by the setting's name. It was read as text, with its trailing
  slashes cut.
- ADR-0040 is amended, and the shim's README and the MCP client guide say
  what it forwards
  ([`src/harness-shim/README.md`](src/harness-shim/README.md#what-it-forwards)).
