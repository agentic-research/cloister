# Tenants

A **tenant** is what the gateway serves that is not its own machinery: an MCP
server, whose tools it lists and calls at `/mcp`, or a surface at paths of its
own. Each has a page here, which says what it is, how the gateway reaches it
and what it needs to run. (An organization with a gateway of its own is called
a tenant too: [tenancy-model.md](../reference/tenancy-model.md).)

| File | Tenant | Its tools or paths |
|---|---|---|
| [`bead-mcp.md`](bead-mcp.md) | The gateway's own bead store. It is to give way to rosary (`cloister-c8b907`) | `bead_*` |
| [`rosary-mcp.md`](rosary-mcp.md) | rosary: beads in a store of its own, agent dispatch, workspaces, threads, decades and pipelines | `rsry_*` |
| [`mache-mcp.md`](mache-mcp.md) | mache: structural search of a source tree | `mache_*` |
| [`llo-mcp.md`](llo-mcp.md) | ley-line-open's daemon: a parsed source tree, language-server queries, and writes of files. No placement starts it | `lsp_*`, `sheaf_*`, `hdc_*`, `llo_execution_*`, and names with no prefix (`status`, `query`, `propose`, …) |
| [`canonical-hours-mcp.md`](canonical-hours-mcp.md) | canonical-hours: a board of pull requests and Linear issues. No placement starts it | `get_board`, `trigger_tick`, `resolve_addressed_review_threads`, `dismiss_stale_bot_reviews` |
| [`identity-bridge.md`](identity-bridge.md) | The gateway's identity, as OIDC, WebFinger and Nostr clients read one, and a token endpoint | `/.well-known/openid-configuration`, `/.well-known/jwks.json`, `/.well-known/webfinger`, `/.well-known/nostr.json`, `/oauth/token` |
| [`notme-proxy-mcp.md`](notme-proxy-mcp.md) | The companion a `udsForward` or `leylineNet` backend calls through. This repository's cluster has no such backend, so it declares none | None of its own |

The declaration says the rest of each.
[`gateway/gateway.json`](../../gateway/gateway.json) holds each backend, with
the names it claims and the bindings it is reached by, and
[backend-kinds.md](../reference/backend-kinds.md) says what each kind of
backend is. [The topology page](../reference/bundle-topology.md), which
`cluster.toml` renders, holds each bundle, its tier and its connections.

## The gateway's own routes

A route of one of these kinds serves no tenant: the gateway answers it, or
relays it whole.

| Kind | What it serves |
|---|---|
| `health` | `GET /health`, for a liveness probe |
| `wellKnownInterlace` | The discovery index, `/.well-known/interlace/index.json`: the gateway's key, policy and epochs ([ADR-0007](../adr/0007-interlace-substrate.md)) |
| `disclosure` | What the gateway has recorded of a peer, `/interlace/peers/<fingerprint>` ([ADR-0007](../adr/0007-interlace-substrate.md)) |
| `caBundle` | The CA bundle of each epoch, `/interlace/ca-bundle`, for a check of an old receipt ([RECEIPTS.md](../../interlace-spec/0.2.0-draft/RECEIPTS.md) §2.3) |
| `ociRegistry` | An OCI registry, `/v2/` ([ADR-0029](../adr/0029-oci-per-repo-membership-boundary.md)) |
| `wellKnownMcpRegistry` | The MCP servers behind the gateway, as a registry lists them, `/.well-known/mcp-registry` ([ADR-0016](../adr/0016-cloister-as-private-mcp-registry.md)) |
| `vaultProxy` | A request sent on with a credential the vault holds, `/vault/proxy` ([ADR-0024](../adr/0024-credential-isolation-capability.md)) |
| `serviceBindingProxy` | What a peer serves, relayed from the service its binding names: notme's, at `/identity` ([what it mints](identity-bridge.md)) |
| `httpProxy` | The same from a URL. This repository's cluster declares none |
| `tenantDispatch` | A request for another organization's gateway, handed to it ([tenancy-model.md](../reference/tenancy-model.md)). This repository's cluster declares none |

## Adding a tenant

1. Declare it in [`cluster.toml`](../../cluster.toml): an `[inputs.<name>]` row
   for an MCP server that publishes a `server.json`, then
   `task cluster:resolve`; a `[[routes.mcp.backends]]` row for any other; or a
   route of a new kind for one that is no MCP server. Name each of its tools
   whose calls the gateway should attest in `[[routes.mcp.attests]]`
   ([What a route attests](../reference/backend-kinds.md#what-a-route-attests)).
2. If the cluster is to run it, declare its bundle, with a `[[connections]]`
   row from each bundle that calls it.
3. Run `task cluster:toml cluster:ts`, which writes `gateway/`,
   `cluster.compose.yaml` and `src/generated/cluster.ts`.
4. Write its page here, `<name>-mcp.md` for an MCP server, and give it a row
   above. `task lint:tenant-docs`
   ([`lint/tenant-docs.mjs`](../../lint/tenant-docs.mjs)) fails while a tenant
   has no page, and for a page no tenant has.

A new kind of route or backend needs an ADR first ([CLAUDE.md](../../CLAUDE.md)).

## See also

- [ADR-0002](../adr/0002-edge-router-protocol-agnostic-backends.md): an edge router with protocol-agnostic backends
- [ADR-0004](../adr/0004-capnp-manifest.md): the manifest's schema
- [ADR-0006](../adr/0006-derived-tool-schemas.md): tools an upstream lists itself
- [ADR-0011](../adr/0011-hypervisor-bundle-boundary.md): the tiers
- [ADR-0013](../adr/0013-slice-grant-enforcement.md): a service binding is what a Worker can reach
- [ARCHITECTURE.md](../ARCHITECTURE.md): what runs, and how a call flows
