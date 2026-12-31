# Authoring a `server.json` for cloister

This is the **server author's** side of integration: how you describe an
MCP server so cloister can consume it as an input and route its tools.
(The client side — how a client connects to cloister's `/mcp` face — is
[`mcp-client.md`](mcp-client.md).)

A `server.json` is the standard [MCP registry](https://github.com/modelcontextprotocol/registry)
document that describes an MCP server: its name, version, and how to
reach it. cloister reads that document when you `cloister add` the server
as an input. Those fields do not say which tools are the server's. A small
cloister-specific block under `_meta` names them, and what each is listed under.

**TL;DR:**
- Add `_meta."art.cloister/v1".groups[]` to name your tools. Each group
  becomes **one** backend.
- A `server.json` without it works too: its tools are listed under the name the
  operator gives the input (§5).
- Publish more than one image? Add `bundles[]` to say which bundle runs
  which (§4).
- The wire schema (exhaustive field rules) lives in
  [`leyline-schema-spec/mcp-tool/v1/`](https://github.com/agentic-research/ley-line-open/blob/main/rs/ll-core/schema-spec/mcp-tool/v1/README.md);
  this page is the how-to.

---

## 1. The minimum viable `server.json`

The standard MCP fields describe *what the server is* and *how to reach
it*. Here is rosary's (abridged) — a real one in this ecosystem, at the
root of the [rosary](https://github.com/agentic-research/rosary) repo:

```json
{
  "$schema": "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
  "name": "io.github.agentic-research/rosary",
  "title": "rosary",
  "description": "Agent orchestration and bead work-tracking: …",
  "version": "0.8.1",
  "repository": { "url": "https://github.com/agentic-research/rosary", "source": "github" },
  "packages": [
    { "registryType": "oci", "identifier": "ghcr.io/agentic-research/rosary", "version": "0.8.1" }
  ],
  "remotes": [
    {
      "type": "streamable-http",
      "url": "http://localhost:{port}/mcp",
      "variables": { "port": { "default": "8383" } }
    }
  ]
}
```

That is enough for cloister to know the server and the image it runs as, and to
serve its tools. None of these fields names a tool, so each would be listed
under the input's name (§5). The block of §2 names them. rosary's has one group,
with every `rsry_*` tool in it, so they keep the names rosary gives them.

> **Vendor `_meta` is yours to use.** rosary also ships
> `_meta."io.github.agentic-research.rosary/transports"` and
> `.../tools` — its own reverse-DNS namespace for launch commands and a
> tool inventory. cloister ignores those; it only reads the
> `art.cloister/v1` key. The two coexist under `_meta` without conflict.

---

## 2. Opt into tool-group composition

To tell cloister which tools are yours and how to partition them, add **one**
block under `_meta`, keyed `art.cloister/v1`. An example, over a few of
rosary's tools:

```json
{
  "_meta": {
    "art.cloister/v1": {
      "groups": [
        {
          "name": "beads",
          "advertisedPrefix": "rsry_bead_",
          "upstreamNames": ["rsry_bead_create", "rsry_bead_search", "rsry_bead_close"]
        },
        {
          "name": "dispatch",
          "advertisedPrefix": "rsry_",
          "upstreamNames": ["rsry_dispatch", "rsry_scan", "rsry_run_once"]
        }
      ]
    }
  }
}
```

**Each group becomes exactly one cloister backend.** Two groups → two
backend declarations in the gateway's declaration (`gateway/gateway.json`).

| Group field | Required? | Becomes | Meaning |
|---|---|---|---|
| `name` | **yes** (non-empty, unique in this file) | backend identifier | What operators see in `gateway/gateway.json`, logs, disclosure output. Keep it short and descriptive. |
| `upstreamNames` | **yes** (non-empty list) | the backend's `claims` | The **explicit, closed** list of upstream tool names this backend owns. |
| `advertisedPrefix` | no (default `""`) | `handlesPrefix` | Prefix cloister uses to route + advertise. Empty = bare-name advertisement. |

Three rules worth internalizing:

1. **Partitioning is closed by design.** cloister does **no** inference —
   no prefix scanning, no description parsing. A tool is in a group
   only if you name it in that group's `upstreamNames`. Tools you don't
   list are not bound to any backend by this block.
2. **Empty `upstreamNames` is invalid** (a no-op group). An empty
   `groups: []` names no tools, as leaving the block out does (§5).
3. **Don't double-prefix.** If every `upstreamNames` entry already
   starts with `advertisedPrefix`, cloister advertises them verbatim
   rather than re-prefixing. So `advertisedPrefix: "rsry_bead_"` over
   `["rsry_bead_create", ...]` advertises `rsry_bead_create`, not
   `rsry_bead_rsry_bead_create`. If none does, cloister advertises each
   with the prefix added, and removes it again from a call's name before
   the call reaches your server. A group whose names mix the two is
   refused when cloister resolves it.

---

## 3. (Optional) declare default tenancy

If your server has an opinion about *how it should be deployed*, add a
`tenancy` block alongside `groups`. It is meant as a default the operator's
`cluster.toml [inputs.<name>].tenancy` overrides, not a mandate, and
cloister does not read it yet (below).

```json
"art.cloister/v1": {
  "groups": [ /* ... */ ],
  "tenancy": {
    "default_mode": "external",
    "trusted_tier": false,
    "shares_workerd_with": []
  }
}
```

- `default_mode`: `"co-located"` (share a workerd process — the default),
  `"external"` (own process/container, reached over a connection — the right
  answer for Go-native / non-V8 servers like rosary), or `"per-tenant"`
  (own process per tenant, strongest isolation).
- `trusted_tier`: `true` only if the server may carry hypervisor-layer
  bindings. Defaults to `false`; the substrate fails closed.
- `shares_workerd_with`: names of other inputs this one must co-locate
  with.

Nothing in cloister reads this block yet. Where an input runs is what the
operator writes in `cluster.toml`: `[inputs.<name>.tenancy] host` and
`sharesHostWith`, the names
[ADR-0089](../adr/0089-workerd-is-a-runtime-inside-a-placed-bundle.md) §5
gives `workerdId` and `sharesWorkerdWith`, and `perTenant` on the bundle the
input runs in. `cluster.toml` has no field `default_mode` would default: the
parser refuses `tenancy.mode`, which nothing read
([ADR-0030](../adr/0030-multi-workerd-tenant-isolation.md) §A5, amended
2026-12-21).

Full semantics: [`leyline-schema-spec/mcp-tool/v1/wire/meta-groups.md`](https://github.com/agentic-research/ley-line-open/blob/main/rs/ll-core/schema-spec/mcp-tool/v1/wire/meta-groups.md).
The framing is ADR-0030 §A5 (composable tenancy).

---

## 4. (Optional) say which bundle runs which image

A server that publishes more than one image says which bundle runs which, in
a `bundles` list alongside `groups`. cloister cannot work it out from the
images' names: notme's bundle `notme-identity` runs the image
`ghcr.io/agentic-research/notme`. Each image is one of your `packages[]` oci
entries, or, for a server that publishes images and serves no MCP, one of the
`artifacts` under `_meta."io.modelcontextprotocol.registry/publisher-provided"`
([ADR-0038](../adr/0038-derive-bundle-image-from-packages.md)).

```json
"art.cloister/v1": {
  "bundles": [
    {
      "name": "acme-api",
      "package": "ghcr.io/acme/api",
      "tier": "cluster",
      "kind": "external",
      "httpPort": 8080,
      "rationale": "Serves the API over HTTP."
    },
    {
      "name": "acme-indexer",
      "package": "ghcr.io/acme/indexer",
      "kind": "external",
      "ipcSocket": "/run/acme/indexer.sock"
    }
  ]
}
```

| Field | Required? | Meaning |
|---|---|---|
| `name` | **yes** (non-empty, unique in this list) | The bundle, as the operator's `cluster.toml` names it. |
| `package` | **yes** (non-empty) | The image the bundle runs: the `identifier` of one of your images, exactly as this file writes it. |
| `tier` | no | `"hypervisor"` or `"cluster"`, the bundle's tier ([ADR-0011](../adr/0011-hypervisor-bundle-boundary.md)). |
| `kind` | no | `"external"` for a process with its own image, `"workerd"` for a Worker in another bundle's workerd. |
| `httpPort` | no | The TCP port the bundle serves HTTP on, from 0 to 65535. 0 means none. |
| `ipcSocket` | no | The unix socket path the bundle serves tool calls on. `""` means none. |
| `rationale` | no | Prose for a person reading the file. cloister does not read it. |

When the input resolves, cloister pins each image a row names in
`cluster.lock.toml` (`[[inputs.<name>.ociBundles]]`), with what the row says
of its bundle. The operator's `cluster.toml` stays authoritative: `task lint`
warns where it says otherwise (Inv 14). A row cloister cannot read refuses the
input, naming the row and the field, and a field this list does not define is
not read.

The list is specified in
[ADR-0041](../adr/0041-image-publish-contract.md) (amended 2026-12-23) until
mcp-tool/v1 defines it.

---

## 5. What happens without the block

A `server.json` with **no** `art.cloister/v1` block names no tools, so the lock
records one backend for the input, with the input's name for a prefix, and the
resolver says so:

```
cloister: input crumb: its server.json has no _meta."art.cloister/v1", so it names no tools. The gateway lists each one the server lists, as crumb_<tool>. …
```

The gateway asks the server for its tools, lists `get` as `crumb_get`, and hands
a call of `crumb_get` on as `get`. The names are the operator's then, since the
input's name is: one that renames the input renames its tools. A server whose
own tools start with that name already is listed with it twice
(`crumb_crumb_get`). Add the block from §2 to name the tools yourself, with one
group if you want one backend.

---

## 6. The full loop — from `server.json` to routed tools

```
your server.json  ──cloister add──▶  [inputs.<name>] in cluster.toml
                                             │
                   cloister add, or task cluster:resolve after an edit
                                             │  (fetch + hash + parse _meta)
                                             ▼
                                     cluster.lock.toml  (pinned sha256 + generatedBackends)
                                             │
                                        task cluster:toml
                                             ▼
                              backends on /mcp in gateway/gateway.json
```

### Add it

```sh
# github (whole repo — resolves the root server.json; the input is named rosary, the repository's name)
cloister add github://agentic-research/rosary@main

# a local file (absolute path), which names no input, so --name is required
cloister add file:///abs/path/to/server.json --name rosary
```

Each form names one `server.json`, and a `github://` ref without a path
names the repository's root `server.json`. A ref is a URL written as a URL
parser writes it, with no username or password, and the resolver refuses one
it would read another way before it fetches anything, naming the form to
write. It reads the bytes as a JSON object and refuses bytes that are not
one, naming the input ([ADR-0026](../adr/0026-tool-composition-model.md),
amended 2026-12-23).

An `io.github.org/<owner>/<repo>@<ref>` ref, another spelling of the
`github://` form, is refused, naming the `github://` ref it stood for. A
registry name is `io.github.<owner>/<name>`, as a `server.json`'s `name`
writes it, and the resolver does not ask a registry yet.

`cloister add` acts on the cluster in the current directory, or in the one
`--dir` names. It resolves the new input with every other input its
`cluster.toml` declares (fetches each `server.json`, hashes it, parses
`_meta.art.cloister/v1`), then adds an `[inputs.rosary]` block to
`cluster.toml` and writes the pins + derived backends into
`cluster.lock.toml`. It writes neither file unless every input resolves.

### The `[inputs.<name>]` block it writes

```toml
[inputs.rosary]
ref = "github://agentic-research/rosary@main"
```

with `version`, `provides` and `requires` when you pass `--version`,
`--provides` and `--requires`. A `version` is the one the `server.json` states,
as it writes it, and an input whose `server.json` states another is refused. How
the gateway reaches the tool is yours to declare, as the root `cluster.toml` does
for rosary:

```toml
[inputs.rosary]
ref            = "github://agentic-research/rosary@<commit>"
version        = "0.8.1"
serviceBinding = "ROSARY_BUNDLE"     # under workerd: the service binding it is reached through
urlBinding     = "ROSARY_MCP_URL"    # on Cloudflare: the variable that holds its URL
```

A server outside the cluster that asks for a token is reached through the vault:
the input names a vault service, `vaultService`, in place of the two bindings
([GETTING-STARTED §12](../../GETTING-STARTED.md#12-reference--adding-a-new-mcp-fronted-service),
step 3).

Then `task cluster:resolve` writes those names into the lock's backends, and
`task cluster:toml` (`cloister cluster generate`) writes the backends into the
gateway's declaration, `gateway/gateway.json`
([ADR-0090](../adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)).
`cloister cluster generate` refuses an input that brings tools and gives none of
the three.

### Dev-loop override: `from`

While iterating on a `server.json` locally, add a `from` key. It wins
over `ref`, so the resolver reads your working copy instead of the
pinned remote — no re-publish needed between edits:

```toml
[inputs.rosary]
ref  = "github://agentic-research/rosary@main"
from = "file:///Users/you/remotes/art/rosary/server.json"
```

> A `from` is a working-copy edit: `task lint` refuses one in a
> `cluster.toml` git tracks (`lint:dev-escape`). While it is there, every
> command that reads `cluster.toml` and its lock refuses the lock once the
> file is no longer the one it records, and `cloister cluster resolve` pins
> the new bytes.

---

## 7. Reference

- **Wire schema (exhaustive field rules + constraint matrix):**
  [`leyline-schema-spec/mcp-tool/v1/wire/meta-groups.md`](https://github.com/agentic-research/ley-line-open/blob/main/rs/ll-core/schema-spec/mcp-tool/v1/wire/meta-groups.md)
- **Spec proper + the synthetic multi-group vector:**
  [`leyline-schema-spec/mcp-tool/v1/README.md`](https://github.com/agentic-research/ley-line-open/blob/main/rs/ll-core/schema-spec/mcp-tool/v1/README.md)
- **The `bundles` list:** ADR-0041, amended 2026-12-23,
  [`adr/0041-image-publish-contract.md`](../adr/0041-image-publish-contract.md)
- **Why `_meta` reverse-DNS is the extension surface:** ADR-0026,
  [`adr/0026-tool-composition-model.md`](../adr/0026-tool-composition-model.md)
- **Running the resulting tools securely through cloister:**
  [`deployment/secure-art-tools.md`](../deployment/secure-art-tools.md)
- **Client side (connecting to `/mcp`):** [`mcp-client.md`](mcp-client.md)
