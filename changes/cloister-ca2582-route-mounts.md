### 2026-12 — A route's path is where it is mounted

- **A route answers only requests at its path or beneath it** (ADR-0002,
  amended 2026-12-24). Each route kind states what it answers as claims
  (`src/manifest/route-claims.ts`): methods, an optional host, and pathnames
  in URLPattern's syntax. A route matches a request by its claims
  (`claimMatcher`, `src/router.ts`), and each claim lies at or beneath the
  route's declared path.
- **A kind that serves fixed paths is mounted where it serves them.** The
  gateway refuses such a kind declared at another path, naming its mount:
  `/health`, `/mcp`, `/identity`, `/.well-known/interlace/index.json`,
  `/interlace/peers`, `/` for the identity bridge, `/v2`,
  `/.well-known/mcp-registry`, `/interlace/ca-bundle` and `/vault/proxy`.
  The disclosure route's declared path moves from `/interlace/peers/:fp` to
  `/interlace/peers`, and the identity bridge's from
  `/.well-known/identity-bridge` to `/`, in `cluster.toml` and the
  `agent-cluster` and `rosary-dev` recipes. A declaration that names the
  old paths is refused with the new one.
- **A route the routes before it answer in full is refused**, in place of
  the duplicate-path check: two routes may share a path, or one be mounted
  beneath another, while each answers some request. A tenant row the rows
  before it answer in full is refused too.
- **A tenant row's value is one a request can carry.** `compileDispatchTable`
  refuses an SNI value a URL parser reads as another host, and a path prefix
  it reads as another path or that has an empty segment. A path-prefix row
  of `/` takes every path and strips nothing.
