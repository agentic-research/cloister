# Secure ART tool operation

This page is the operator story for running ART's core tool surfaces
through cloister's single `/mcp` face.

The goal is simple: clients talk to cloister; cloister mediates auth,
receipts, registry discovery, and bundle routing; individual tools stay
behind the router as cluster-tier bundles or explicitly configured
upstreams.

## Current state

| Tool | Cloister status | MCP surface | How the gateway reaches it |
|---|---|---|---|
| `mache` | Default cluster-tier bundle | `mache_*` | Through its connection to the bundle, `MACHE_MCP`; on Cloudflare, at the address `MACHE_MCP_URL` gives |
| `rosary` / `rsry` | Default cluster-tier bundle | `rsry_*` | Through its connection to the bundle, `ROSARY_BUNDLE`; on Cloudflare, at the address `ROSARY_MCP_URL` gives |
| `leyline`, ley-line-open's daemon | Default cluster-tier bundle (`llo`) | `lsp_*`, `query`, `propose` and [the rest](../tenants/llo-mcp.md#its-tools) | Through its connection to the bundle, `LSP_MCP`; on Cloudflare, at the address `LLO_MCP_URL` gives |

`cluster.toml` declares the three bundles. The backends that route to them come
from each one's `server.json`, as `cluster.lock.toml` records it
([how it is written](../integration/authoring-server-json.md)).

The three are therefore the current secure-ops scope. They are part of the
default cloister cluster topology today, and they should work through the same
external `/mcp` face a client or tunnel uses.

## Security boundary

In production, secure operation means every external `POST /mcp` request
enters through `McpEdgeRoute` and passes the Interlace lease gate, which
checks the lease it carries. Transport reachability is not
authorization.

That distinction matters for tunnels:

- Direct HTTP, CF Tunnel, WARP, Tailscale, and OpenAI Secure MCP Tunnel
  are ways to make cloister reachable.
- Service bindings and UDS bridge traffic are ways for cloister-router to
  reach sibling bundles after the external request has already entered
  the router.
- None of those transports replace the Signet/Interlace lease envelope
  that authorizes production tool calls.

The gate is off only in dev mode with no authority (`CLOISTER_MODE=dev`,
and neither `DEV_CA_MASTER` nor `INTERLACE_ROOT_PUBKEY`;
[ADR-0053](../adr/0053-lease-gate-authority-resolution.md)). Leaving
`INTERLACE_ROOT_PUBKEY` unset in any other mode does not turn it off: the
gate refuses every call (`-32005`, CA bundle unavailable).

## Verify the tools

Start the cluster topology using the path appropriate for your host,
then inspect the unified tool list. Each call carries a lease, so these go
through the harness shim at `127.0.0.1:8799`, which signs each request it
forwards with a certificate under the gateway's trust root, printed by the
program `HARNESS_SHIM_CERTIFICATE_COMMAND` names
([src/harness-shim](../../src/harness-shim/README.md#run-it)), and relays a 2xx
answer once its receipt verifies against the gateway's receipt key, which it
is given as `HARNESS_SHIM_RECEIPT_KEY`, and the actor the gateway names, given
as `HARNESS_SHIM_RECEIPT_ACTOR_FP`
([what it checks](../../src/harness-shim/README.md#what-it-checks)):

```sh
curl -s -X POST http://127.0.0.1:8799/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' \
  | jq -r '.result.tools[].name' \
  | rg '^(mache_|rsry_|lsp_)'
```

Expected:

- At least one `mache_*` tool appears.
- At least one `rsry_*` tool appears.
- At least one `lsp_*` tool, ley-line-open's, appears.

If one is missing, the gateway could not list that server's tools, and its
log says why, naming the backend (`"target":"mcp_proxy"`,
`"op":"list_tools"`). Check that the bundle runs where the table above says the
gateway asks it.

The safe smoke calls are read-oriented:

```sh
curl -s -X POST http://127.0.0.1:8799/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"mache_get_overview","arguments":{}}}' \
  | jq

curl -s -X POST http://127.0.0.1:8799/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"rsry_status","arguments":{}}}' \
  | jq
```

A client that signs its own requests sends them to the gateway with the
Signet headers minted for the calling peer. A transport tunnel may carry
those bytes, but it does not mint or validate them by itself.

## What the gate proves

`task lint` serves this repository's gateway by its image's command, with the
lease gate on, an authority made for the test, and a stand-in for each MCP
server ([`gen/test/emit-workerd-code.test.mjs`](../../gen/test/emit-workerd-code.test.mjs)).
A caller that holds one of that authority's certificates is listed every tool
the declaration names, `mache_*` and `rsry_*` among them, and a caller with no
lease is refused.

## Deferred tools

`lectio` is intentionally out of scope for this runbook. Adding it as a
future memory bundle needs a separate intake for packaging, endpoint
shape, credential handling, write posture, storage, and tenant isolation.
Do not treat a tunnel or shared token as production authorization; any
future bundle must preserve the same cloister lease boundary described
above.

## Related work

- `cloister-31a988` tracks this secure ART tools operation story.
- `cloister-31c844` proves the existing `mache` and `rosary` paths.
- `cloister-22a5ca` tracks ADR-0037 for secure MCP ingress transports
  and lease bridges.
