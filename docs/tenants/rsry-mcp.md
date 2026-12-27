# rsry-mcp

The `rsry_*` tools surface [rosary](https://github.com/agentic-research/rosary)
— the bead substrate's MCP server. rosary exposes bead orchestration
(`rsry_bead_create`, `rsry_bead_search`, `rsry_bead_close`,
`rsry_bead_comment`, …), agent dispatch (`rsry_dispatch`,
`rsry_dispatch_record`), workspace lifecycle, decade + thread topology,
and pipeline queries. Cloister advertises each under rosary's own name; with
`dynamicTools = true` the full upstream catalog flows through.

Per [ADR-0033](../adr/0033-bd-substrate-binding.md): rsry IS the MCP
server; `bd` (the dolt-sql-server-backed bead tracker) is the storage
layer rsry consumes underneath. Cloister talks to rsry; rsry talks to
bd's Dolt. The MySQL wire stays inside rosary's bundle.

## Wire

`cloister cluster resolve` derives the backend from rosary's `server.json` at
the version `cluster.toml` pins: the `rosary` row of `[[generatedBackends]]` in
[`cluster.lock.toml`](../../cluster.lock.toml), which
`cloister cluster generate` writes into
[`gateway/gateway.json`](../../gateway/gateway.json). It is an `mcpProxy` that
handles the prefix `rsry_`:

- **Its tools** are the ones rosary lists. Cloister asks it for `tools/list`
  and keeps the answer for a while (`dynamicTools`, ADR-0006). `claims` holds
  the names rosary's `server.json` gives, and the gateway routes a call of each
  to rosary.
- **Its names** go through as they are, since rosary's own begin with `rsry_`.
- **Its sessions**: cloister opens an MCP session with rosary before it calls a
  tool (`requiresSession`).

## What the gateway records of a call

Rosary shows a bead as it writes it, and has no column for a digest of one. So
the gateway attests the call. For each tool of rosary's that a client asks to
write a bead, the `/mcp` route in [`cluster.toml`](../../cluster.toml) has a row:

```toml
[[routes.mcp.attests]]
beadId = "/id"
tool = "rsry_bead_create"
```

A call a lease admits then has two rows in its peer's chain: what was asked,
written before rosary is asked, and what was answered, written before the
client is. `beadId` says where rosary's answer holds the bead's id, as a JSON
Pointer into the tool's value, and the answer's row names that bead. It is
empty for a tool whose answer names no one bead: `rsry_decompose` creates
several, and `rsry_run_once` may be asked for none. See
[ADR-0012](../adr/0012-truststore-vs-beadstore.md), amended 2026-12-27, and
the reference's [What a route attests](../reference/backend-kinds.md#what-a-route-attests).

A lease for one of rosary's tools is `tool:<name>:*`: the scope's last part is
the call's `repo` argument, and rosary's tools take a `scope` or a `repo_path`
instead (interlace-spec 0.2.0-draft
[SCOPES.md](../../interlace-spec/0.2.0-draft/SCOPES.md) §4.1).

## Required bindings

| Binding | Kind | Where | Purpose |
|---|---|---|---|
| `ROSARY_BUNDLE` | service binding | Generated from [`cluster.toml`](../../cluster.toml), where it is the gateway's env row bound to connection `rosary-bundle`, into the config the gateway's host serves (`gateway/config.capnp`, [ADR-0090 §2](../adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)): a binding to the external service `cloister.ROSARY_BUNDLE`. Every placement gives its address on workerd's command line: compose `unix:/run/cloister-uds/rosary/rosary.sock`, `task serve:local` `127.0.0.1:8383` ([ADR-0075 §14, §15](../adr/0075-one-graph.md)) | The workerd path |
| `ROSARY_MCP_URL` | `text = "http://localhost:8383/mcp"` | [`wrangler.toml`](../../wrangler.toml) | Local-dev fallback for `wrangler dev` (no compose, no UDS forwarder) |

When a backend has both, the binding wins over the URL var
([`mcp-proxy.ts`](../../src/manifest/backends/mcp-proxy.ts)). Under
workerd the binding is generated from `cluster.toml` and `config.capnp`
declares the URL var empty, since an address in the config is refused
(Inv 16 (e), [ADR-0075 §14](../adr/0075-one-graph.md)). On Cloudflare
there is no `external` service to bind, and the URL var in
`wrangler.toml` is the path.

No vault slice today. Phase 1 of ADR-0033 ships unauthenticated on
the wire — rosary's UDS is filesystem-ACL'd inside the cluster, same
posture as mache + llo. Phase 2 (deferred) adds bearer-token auth via
vault per ADR-0024 cred-iso/v1 when a deployment shape needs
cross-tenant rosary consumption.

## Version pin

`[inputs.rosary]` in [`cluster.toml`](../../cluster.toml) names the release, and
[`cluster.compose.yaml`](../../cluster.compose.yaml) runs its image by digest
(service `rosary`). The compose service binds the UDS socket inside
`/run/cloister-uds/rosary/`, a volume mounted into the rosary container
and the two bundles with a connection to it, cloister-router and
notme-proxy, and into no other (ADR-0075 §5, §11).

## Upstream project

- Repo: [github.com/agentic-research/rosary](https://github.com/agentic-research/rosary)
- Process: `rsry mcp --ipc-socket /run/cloister-uds/rosary/rosary.sock`
- Transport: MCP Streamable HTTP over Unix domain socket
- Storage substrate: bd-managed Dolt at `.beads/dolt/cloister/`
  (per ADR-0033). rosary reads via MySQL when bd's dolt sql-server
  is up; falls back to embedded Dolt otherwise.

## Auth

Phase 1 (today): no auth on the rsry wire. Same posture as mache +
llo — UDS filesystem ACL is the perimeter, cluster-internal trust is
sufficient. The gate stays on cloister's `/mcp` endpoint where lease
verification + scope checks run per ADR-0007.

Phase 2 (deferred): bearer-token auth mediated by vault per ADR-0024.
Token in `Authorization: Bearer <token>` header, injected by Vault DO,
opaque to cloister, rotatable at deploy boundary. Required for any
deployment shape where rosary's UDS becomes cross-tenant or
externally-reachable.

## Coexistence with `bead_*` (cloister's BeadStore DO)

Today cloister has TWO bead substrates:

- `bead_*` tools → cloister's own BeadStore DurableObject (`binding =
  BEAD_STORE`, `kind = durableObject`). DO SQLite tables; not
  Dolt-backed; not visible to bd or `git`-cloned consumers.
- `rsry_*` tools → rosary bundle → bd's Dolt at `.beads/dolt/cloister/`
  (this page). Travels with the repo via `bd dolt push/pull`.

A tool's name says which it writes: `bead_create` makes a bead in the first
and nowhere else, and `rsry_bead_create` in the second, with rosary's own
arguments ([ADR-0033](../adr/0033-bd-substrate-binding.md), Amendment 3). The
gateway attests the calls of both that write a bead. Operators choose per repo
which is canonical for new beads. The first is deprecated (ADR-0033 D5,
amended 2026-06-24); deleting it, and moving what it holds, is
`cloister-f34f7b`.

## Cross-references

- [ADR-0033](../adr/0033-bd-substrate-binding.md) — the substrate binding decision
- [ADR-0004](../adr/0004-capnp-manifest.md) — the manifest schema
- [ADR-0006](../adr/0006-derived-tool-schemas.md) — dynamicTools passthrough + TTL cache + Derived schema verification
- [ADR-0011](../adr/0011-hypervisor-bundle-boundary.md) — why rosary is **cluster-tier** (removable without breaking the cluster)
- [ADR-0013](../adr/0013-slice-grant-enforcement.md) — V8 isolate + service-binding-as-syscall is what keeps cross-bundle access safe
- [ADR-0015](../adr/0015-mcp-spec-alignment.md) — `mcpProxy` as the spec-aligned form of `httpForward`
- [ADR-0024](../adr/0024-credential-isolation-capability.md) — cred-iso/v1 (the bearer-token Phase 2 hook)
- Tracking bead `cloister-9d19e3` — ADR-0033 design
- Tracking bead `cloister-c2bd47` — implementation
