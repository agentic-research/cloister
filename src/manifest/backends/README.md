# `src/manifest/backends/` — `ToolBackend` implementations

A file for each `kind` in the [`manifest/cluster.capnp`](../../../manifest/cluster.capnp)
`Backend` union, and the files they share. A kind's file implements the
`ToolBackend` interface from `src/backends.ts`: which tools the backend
lists, whether it answers a name (`handles`), and its call (`invoke`). So
the MCP edge hands a `tools/call` to the one backend that answers its tool.
Per [ADR-0002](../../../docs/adr/0002-edge-router-protocol-agnostic-backends.md),
the backend abstraction is the seam that lets cloister speak to
heterogeneous upstream tools without baking transport choices into the
edge.

This directory README is the **per-file implementation map**. For the
operator-facing reference (when to use each kind, anchor ADRs, etc.)
see [`docs/reference/backend-kinds.md`](../../../docs/reference/backend-kinds.md).

## Files

| File | `kind` | Transport | Notes |
|------|--------|-----------|-------|
| `durable-object.ts` | `durableObject` | DO RPC | Sends MCP's `tools/call` to the DO a key argument names (e.g. `repo`, `session_id`), and reads its answer as an MCP upstream's (`upstreamToolCall`, `src/mcp-client.ts`). Used for BeadStore and other per-key state. |
| `mcp-proxy.ts` | `mcpProxy` | HTTP: a service binding, the global `fetch`, or the vault | POST `tools/call` JSON-RPC to an upstream MCP HTTP endpoint, by the way its declaration gives (`UpstreamWay`, `upstream.ts`). Supports MCP Streamable HTTP session handshake (`requiresSession`) and ADR-0006 derived tools (`dynamicTools`). Says of each request who it is made for: the peer whose own request causes it, or the backend, for a listing every client shares (ADR-0092). Writes each request and reads each answer through cloister's one MCP client (`src/mcp-client.ts`). |
| `service-binding.ts` | `serviceBinding` | workerd `Fetcher` | Same wire shape as `mcpProxy`, a `tools/call` with no session written and read by `upstreamToolCall` (`src/mcp-client.ts`), but the upstream is another Worker exposed as a service binding — no network hop. |
| `uds-forward.ts` | `udsForward` | capnp over HTTP → companion → UDS | For the socket a request names: sends the capnp `ToolCall` to the companion its declaration names (`companion.ts`) with `X-Cloister-Transport: uds` + `X-Cloister-Socket-Path` and companion opens the UDS. Per ADR-0005 amendment 2026-04-30. A socket fixed in `cluster.toml` is a connection, which workerd dials itself (ADR-0075 §14). |
| `leyline-net.ts` | `leylineNet` | capnp over loopback HTTP → companion | The cloister↔companion IPC seam: encode `ToolCall` via `src/wire/tool-call.ts`, POST it to the companion its declaration names (`companion.ts`), decode `ToolResult` via `src/wire/tool-result.ts`. AEAD / signing live at companion's egress face — see [ADR-0005](../../../docs/adr/0005-internal-wire-leyline-net.md). |
| `companion.ts` | — | — | The one call the two kinds above make: which companion a backend goes through (`companionOf`), and the `ToolCall` it takes and the `ToolResult` it answers (`callThroughCompanion`). Per ADR-0005, amended 2026-12-27. |
| `event-stream.ts` | — | — | An event stream (`text/event-stream`) read as HTML says to read one, for the answers an MCP upstream sends in one (`src/mcp-client.ts`). |
| `shared-ask.ts` | — | — | What several requests need of an upstream at once, asked for once: `mcpProxy`'s listing of its tools, and a session with it. It goes on though the client whose request began it leaves, and nobody waits for it longer than 30 seconds (`SharedAsk`). Per ADR-0006, amended 2026-12-31. |
| `upstream.ts` | — | — | How `mcpProxy` finds its upstream and the two kinds above their companion: the service binding the declaration names, where it is bound, else the URL its variable holds (`boundUpstream`). |
| `vaulted-upstream.ts` | — | — | The other way `mcpProxy` has to its upstream: the vault service its declaration names makes each of its requests, with the credential the upstream asks for (`vaultedWay`), and a request the vault refused is told apart from an answer of the upstream's (`NotSent`). Per ADR-0092. |

## How they fit

```mermaid
flowchart LR
    MCP["McpEdgeRoute<br/>(src/routes/mcp.ts)"]
    DO["DurableObjectToolBackend"]
    HTTP["McpProxyToolBackend"]
    SVC["ServiceBindingToolBackend"]
    UDS["UdsForwardToolBackend"]
    LN["LeylineNetToolBackend"]
    DONS[("DO namespace<br/>(BeadStore, …)")]
    UPHTTP[("upstream MCP<br/>over HTTP")]
    VAULT[("CredentialVault DO<br/>(adds the credential)")]
    UPSVC[("upstream MCP Worker<br/>(service binding)")]
    COMP[("cloister-companion<br/>(Rust sidecar)")]

    MCP --> DO --> DONS
    MCP --> HTTP --> UPHTTP
    HTTP --> VAULT --> UPHTTP
    MCP --> SVC --> UPSVC
    MCP --> UDS --> COMP
    MCP --> LN --> COMP
```

A given `tools/call` reaches exactly one backend: the edge
(`McpEdgeRoute.callTool`, `src/routes/mcp.ts`) takes the one whose
`handles(name)` claims it, and answers a name none claims as an unknown
tool. A backend whose tools are all declared claims those alone
(`DeclaredTools`, `src/manifest/spec.ts`). An `mcpProxy` backend also
claims the names it lists for its upstream's tools: each is its
`stripPrefix` then the upstream's name, for each tool its `claims` names
or, with none, each whose name it lists starts with its `handlesPrefix`
(`ProxyToolNames`). The declaration's check refuses two backends that can
list one name (`src/manifest/check.ts`), so families can share a prefix
(mache's groups all list under `mache_`) and still claim one name each —
see [ADR-0006](../../../docs/adr/0006-derived-tool-schemas.md) for the
dynamic-tools merge rules and the 2026-12-23 amendment for the names.

## When to edit

Adding a new backend kind is a three-file commit (per
[`manifest/README.md`](../../../manifest/README.md)):

1. Add the `kind` + per-kind spec struct in `manifest/cluster.capnp`.
2. Type each binding it names in `src/manifest/types.ts`.
3. Add a file here, implementing `ToolBackend`, and register it in
   `src/manifest/runtime.ts`'s kind→factory map.

The two backends that call through the companion (`udsForward` and
`leylineNet`) share `companion.ts`, which writes and reads the capnp
messages with the codec in [`src/wire/`](../../wire/README.md). A new kind
that asks the companion calls it too.
