# rsry-mcp

The `rsry_*` tools surface [rosary](https://github.com/agentic-research/rosary)
— the bead substrate's MCP server. rosary exposes bead orchestration
(`rsry_bead_create`, `rsry_bead_search`, `rsry_bead_close`,
`rsry_bead_comment`, …), agent dispatch (`rsry_dispatch`,
`rsry_dispatch_record`), workspace lifecycle, decade + thread topology,
and pipeline queries. Cloister advertises each under rosary's own name; with
`dynamicTools = true` the full upstream catalog flows through.

Cloister reaches rosary by MCP alone
([ADR-0033](../adr/0033-bd-substrate-binding.md), D3 and Amendment 2), so what
rosary keeps its beads in is its own. The release `cluster.toml` pins keeps a
repository's beads through a [Dolt](https://www.dolthub.com/) server where the
repository has `.beads/dolt/`, and in a SQLite `beads.db` where it does not.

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
| `ROSARY_BUNDLE` | service binding | Generated from [`cluster.toml`](../../cluster.toml), where it is the gateway's env row bound to connection `rosary-bundle`, into the config the gateway's host serves (`gateway/config.capnp`, [ADR-0090 §2](../adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)): a binding to the external service `cloister.ROSARY_BUNDLE`. Every placement gives its address on workerd's command line, from the port `cluster.toml` declares for rosary: compose `rosary:8383`, `task serve:local` `127.0.0.1:8383` ([ADR-0075 §14, §15](../adr/0075-one-graph.md)) | The workerd path |
| `ROSARY_MCP_URL` | `text = "http://localhost:8383/mcp"` | [`wrangler.toml`](../../wrangler.toml) | Where a gateway under `wrangler dev` reaches rosary on this host |

When a backend has both, the binding wins over the URL var
([`mcp-proxy.ts`](../../src/manifest/backends/mcp-proxy.ts)). Under
workerd the binding is generated from `cluster.toml` and `config.capnp`
declares the URL var empty, since an address in the config is refused
(Inv 16 (e), [ADR-0075 §14](../adr/0075-one-graph.md)). On Cloudflare
there is no `external` service to bind, and the URL var in
`wrangler.toml` is the path.

No vault slice today. Phase 1 of ADR-0033 puts no credential on the wire, so
who reaches rosary's port decides who calls it ([Auth](#auth)). Phase 2
(deferred) adds bearer-token auth via vault per ADR-0024 cred-iso/v1 when a
deployment shape needs cross-tenant rosary consumption.

## Version pin

`[inputs.rosary]` in [`cluster.toml`](../../cluster.toml) names the release, and
[`cluster.compose.yaml`](../../cluster.compose.yaml) runs its image by digest
(service `rosary`). The gateway reaches it on the network compose makes for
connection `rosary-bundle`, and its port is published on no address of the host
([ADR-0075 §6, §19](../adr/0075-one-graph.md)).

## What it works on

The cluster gives rosary its workspace at `/work`: the directory
`CLOISTER_WORKSPACE` names, or the one compose is run in
([ADR-0078 §3](../adr/0078-needs-are-declared-once-every-placement-provides-them.md)).
A call names a repository there, and rosary keeps that repository's beads in its
`.beads/`:

```json
{ "repo_path": "/work", "title": "Say hello", "files": ["greet.go"] }
```

Rosary's image runs as user 65532, so on Linux a directory only its owner may
write is one rosary can read and not write.

## What it is not given

The cluster gives rosary no configuration: `RSRY_CONFIG` names an empty file.

- It knows no repository by name. A call gives a path, and a tool that reads
  every repository rosary knows, as `rsry_list_beads` and `rsry_status` do,
  finds none.
- It has no store of its own, where it keeps decades, threads, pipelines, agent
  runs and registered repositories. A tool that reads or writes one of those
  answers `backend store not configured`.

To give it a store, keep a configuration in the workspace, say `rosary.toml`,
and name it in `cluster.toml` in place of `/dev/null`: `/work/rosary.toml`.

```toml
[backend]
provider = "sqlite"
path = "/work/.rsry/backend.db"
```

The release `cluster.toml` pins opens a SQLite store that is there, an empty
file included, and makes none that is not. So make the file first, where
rosary's user can write it and the directory it is in.

## Upstream project

- Repo: [github.com/agentic-research/rosary](https://github.com/agentic-research/rosary)
- Process: `rsry serve --transport http --port 8383`, the command rosary's
  `server.json` names for its MCP server
- Transport: MCP Streamable HTTP, at `/mcp`

## Auth

The gateway checks each call's lease and its scope at `/mcp`
([ADR-0007](../adr/0007-interlace-substrate.md)) before it asks rosary.
Rosary's own server takes no credential, so whoever reaches its port can call
it. Under compose that is the gateway, and mache, which shares the gateway's
network namespace and so its networks (`cloister cluster graph` says so of the
edge; [ADR-0075 §16, §19](../adr/0075-one-graph.md)). A deployment where others
reach it needs a credential on that wire, which would come from the vault
([ADR-0024](../adr/0024-credential-isolation-capability.md)). None is declared
today.

## Coexistence with `bead_*` (cloister's BeadStore DO)

Today cloister has TWO bead substrates:

- `bead_*` tools → cloister's own BeadStore DurableObject (`binding =
  BEAD_STORE`, `kind = durableObject`). DO SQLite tables; not
  Dolt-backed; not visible to bd or `git`-cloned consumers.
- `rsry_*` tools → rosary, in the store it keeps for the repository
  ([above](#rsry-mcp)).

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
