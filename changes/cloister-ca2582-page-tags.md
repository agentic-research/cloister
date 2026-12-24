### 2026-12 — Each page the gateway publishes is named by its digest

- The discovery index, the identity bridge's documents (OIDC discovery, JWKS,
  WebFinger, NIP-05), the epochs of the gateway's receipt keys
  (`/interlace/ca-bundle`) and the MCP registry's listing each carry an
  `ETag`: the SHA-256 of the page's bytes, so it changes whenever the page
  does. A request that names the page by it (`If-None-Match`) gets a 304
  ([ADR-0007](docs/adr/0007-interlace-substrate.md), amended 2026-12-24).
- The index had an `ETag` of another form. A client compares a tag and reads
  nothing in it, so one that sends back the old tag is sent the page once.
- `/interlace/ca-bundle` says `must-revalidate`, as the other pages do: a cache
  that cannot reach the gateway does not serve its copy past the page's age.
