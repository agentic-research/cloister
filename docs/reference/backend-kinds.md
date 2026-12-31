# Backend kinds — reference

What each kind of backend is for, and when to use it. An operator declares a
backend in `cluster.toml`'s `[[routes]]`, and so in the gateway's declaration
(`gateway/gateway.json`).

The kinds are the members of the `Backend.kind` union in
[`manifest/cluster.capnp`](../../manifest/cluster.capnp), and
`lint/test/declared-tables.test.mjs` holds the table below to them. Another page
links here rather than list them: the list once stood in more than five files,
and drifted (`cloister-9d4555`).

For the per-file implementation map (which `.ts` file implements
which `kind`) see
[`src/manifest/backends/README.md`](../../src/manifest/backends/README.md).
For the schema decisions behind the kind-typed shape see
[ADR-0002](../adr/0002-edge-router-protocol-agnostic-backends.md) and
[ADR-0004](../adr/0004-capnp-manifest.md).

## The kinds

| `kind` | Transport | One-line purpose | Anchor ADR | Use when |
|---|---|---|---|---|
| **`durableObject`** | DO RPC | Send MCP's `tools/call` to the Durable Object a key argument names (`repo`, `session_id`, …), which answers it as an MCP server does, and read the answer as `mcpProxy` reads one. Per-key durable state. | [ADR-0012](../adr/0012-truststore-vs-beadstore.md) + [ADR-0015](../adr/0015-mcp-spec-alignment.md) | The tool's state has to survive Worker restarts AND is partitioned by a caller-supplied key. BeadStore is the canonical example. |
| **`mcpProxy`** | HTTP `fetch` | POST `tools/call` JSON-RPC to an upstream MCP HTTP endpoint. Supports the MCP Streamable HTTP session handshake (`requiresSession`) and ADR-0006 derived tools (`dynamicTools`). Reads each answer as Streamable HTTP writes one, by its media type: one JSON-RPC response (`application/json`), or an event stream (`text/event-stream`) read as HTML reads one; any other is refused by name. Every backend that speaks MCP's `tools/call` writes and reads through the same client (`src/mcp-client.ts`). Where the client and the upstream both speak MCP 2026-07-28 (`protocolMode`), a tool's request for its client's input reaches the client, and the client's answer the tool ([ADR-0015](../adr/0015-mcp-spec-alignment.md), amended 2026-12-26). | [ADR-0002](../adr/0002-edge-router-protocol-agnostic-backends.md) + [ADR-0015](../adr/0015-mcp-spec-alignment.md) | The upstream tool is itself an MCP server reachable over HTTP — including `mache`, `ley-line-open`, and any operator-declared external MCP, one that asks for a token among them ([below](#the-peer-a-backend-names)). Named `httpForward` before ADR-0015. |
| **`serviceBinding`** | workerd `Fetcher` | Same wire shape as `mcpProxy`, each answer read as it reads one, but the upstream is another Worker exposed as a [service binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/). No network hop. | [ADR-0002](../adr/0002-edge-router-protocol-agnostic-backends.md) | The upstream Worker is co-located in the same cluster / pod. `notme-identity` and the planned in-cluster tool bundles are the targets. |
| **`udsForward`** | capnp over HTTP → `cloister-companion` → UDS | Reaches the socket a request names: the request is wrapped as a capnp `ToolCall`, POSTed to the companion the backend names ([below](#the-peer-a-backend-names)) with `X-Cloister-Transport: uds` + `X-Cloister-Socket-Path`, and companion opens the UDS. A socket fixed in `cluster.toml` needs no companion: workerd dials it through an external service whose address is `unix:<path>` ([ADR-0075 §14](../adr/0075-one-graph.md)). | [ADR-0005](../adr/0005-internal-wire-leyline-net.md) (amended 2026-04-30 and 2026-12-27) | The upstream tool runs as a host-side process reachable only via a Unix domain socket — operator development setups, `mache` running locally outside workerd, etc. |
| **`leylineNet`** | capnp over loopback HTTP → `cloister-companion` | Cloister↔companion IPC seam. Encodes `ToolCall` via `src/wire/tool-call.ts`, POSTs it to the companion the backend names ([below](#the-peer-a-backend-names)), decodes `ToolResult` via `src/wire/tool-result.ts`. AEAD / signing live at companion's egress face. | [ADR-0005](../adr/0005-internal-wire-leyline-net.md) | The upstream tool is reached via the companion's Rust-side network stack — for off-platform peers (signed cross-network calls) and anything that needs companion-side trust mediation. |

## Where the kind is declared

Three matched declarations on every backend:

1. **Schema** — `Backend.kind` `:union` variant in
   [`manifest/cluster.capnp`](../../manifest/cluster.capnp).
   Ordinals are append-only; never renumber. An operator writes the kind
   in `cluster.toml`, and `cloister cluster generate` copies the routes
   into `gateway/gateway.json` as they are. The gateway reads that file by
   [`manifest/cloister.capnp`](../../manifest/cloister.capnp), whose
   backends are this same `Backend`
   ([ADR-0031](../adr/0031-cloister-capnp-as-build-artifact.md), amended
   2026-12-30).

2. **The types** — generated from the schema, with the bindings a kind
   names typed in [`src/manifest/types.ts`](../../src/manifest/types.ts).

3. **Runtime branch** — switch in
   [`src/manifest/runtime.ts`](../../src/manifest/runtime.ts) that
   instantiates one of the `ToolBackend` classes in
   [`src/manifest/backends/`](../../src/manifest/backends/).

Adding a new kind is a three-file commit per the contract in
[`manifest/README.md`](../../manifest/README.md), and a row in the table above.

## The peer a backend names

A backend that asks another program names it by a binding, one for each
deployment path. The gateway takes the first where it is bound, and the second
otherwise (`boundUpstream`,
[`src/manifest/backends/upstream.ts`](../../src/manifest/backends/upstream.ts)):

| A backend of kind | Under workerd, a service binding | On Cloudflare, a variable that holds a URL |
|---|---|---|
| `mcpProxy` | `serviceBinding` | `urlBinding` |
| `udsForward`, `leylineNet` | `companionBinding` | `companionUrlBinding` |

The service binding is an env row of the gateway's own bundle, bound to its
connection to the peer, or the `serviceBinding` of an input that runs in no
bundle ([ADR-0075 §13, §17](../adr/0075-one-graph.md)). The gateway's rendered
config gives it no address: what starts workerd does, a placement or
`task serve:local`, on workerd's command line (§14, §15).

An `mcpProxy` backend can name a vault service in place of the two, by
`vaultService`, on either path. The vault then makes each of its requests, at
the URL the service declares and with the credential its server asks for, which
the deployment gives the gateway as a secret
([ADR-0092](../adr/0092-a-backends-credential-is-the-vaults.md)). Under workerd,
whose config holds no URL, it is the one way to a server outside the cluster. An
input can name one the same way, for each backend it brings.
[GETTING-STARTED §12](../../GETTING-STARTED.md#12-reference--adding-a-new-mcp-fronted-service)
has an example of both.

A backend that says none of these is refused when its declaration is read
([ADR-0005](../adr/0005-internal-wire-leyline-net.md), amended 2026-12-27).
Where the gateway runs in a bundle, `cloister cluster generate` refuses one that
names a service binding which neither an env row nor an input gives, and one that
names a URL alone
([ADR-0090](../adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md) §8).
[notme-proxy's page](../tenants/notme-proxy-mcp.md#declaration) holds a whole
declaration of a companion and a backend that goes through it.

## What a route attests

An `mcp` route names, beside its `backends`, the tools whose calls the gateway
attests, whichever backend lists them:

```toml
[[routes.mcp.attests]]
beadId = "/id"
tool = "rsry_bead_create"
```

A call of one that a lease admits leaves two rows in its peer's chain: what
was asked, before the backend is asked, and what was answered, before the
client is. BlobStore keeps both contents, so name tools that write, and leave
out the ones that read.

- **`tool`** is the name `tools/list` gives. A name no backend of the route can
  list is refused, as is one named twice. So is `bead_create`, whose
  attestation the gateway writes with the bead. The backends an input brings
  are in `cluster.lock.toml`, which `cloister cluster resolve` writes, so lock
  the input before you name a tool of it.
- **`beadId`** is a JSON Pointer (RFC 6901) into the tool's value, to the id of
  the bead it wrote. The value is the result's `structuredContent`, or else the
  JSON its one text block holds. Leave it empty for a tool whose answer names
  no one bead.

See [ADR-0012](../adr/0012-truststore-vs-beadstore.md), amended 2026-12-27, and
interlace-spec 0.2.0-draft
[DISCLOSURE.md](../../interlace-spec/0.2.0-draft/DISCLOSURE.md) §2.1 for what a
peer reads of the rows.

## When this list changes

If you add or remove a `Backend.kind` ordinal in
[`manifest/cluster.capnp`](../../manifest/cluster.capnp), update
the table above. Other docs that mention which kinds exist link
to this page; they don't need to know.

For routes (the `Route.kind` union — `mcp`, `disclosure`,
`wellKnown`, etc.) see the per-route docs under
[`docs/tenants/`](../tenants/README.md).
