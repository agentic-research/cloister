# canonical-hours-mcp

canonical-hours' four tools surface [canonical-hours](https://github.com/agentic-research/canonical-hours)
— a scheduled PR/Linear status board built on eve.dev. `get_board`
(read-only) and `trigger_tick` (runs the tick now) mirror the board's
own REST routes; `resolve_addressed_review_threads` and
`dismiss_stale_bot_reviews` are opt-in mutating actions, gated by
canonical-hours' own `agent/lib/action-gate.ts` (canonical-hours-49ba33)
— cloister forwards the call, it does not additionally authorize it.

Unlike mache/llo (which partition their catalog into several named
`_meta.art.cloister/v1.groups[]`), canonical-hours declares **one**
unprefixed group covering all four tools — the resolver-fallback shape
this doc's own onboarding surfaced a real gap in (see "Resolver
requirement" below), not a real partitioning need.

## Wire (see [`cluster.toml`](../../cluster.toml), and [`cluster.lock.toml`](../../cluster.lock.toml) `[[generatedBackends]]` + [`gateway/gateway.json`](../../gateway/gateway.json) for what it resolves to)

```toml
# cluster.toml
[inputs.canonical-hours]
ref            = "github://agentic-research/canonical-hours/server.json@<sha>"
version        = "0.1.0"
urlBinding     = "CANONICAL_HOURS_MCP_URL"
serviceBinding = "CANONICAL_HOURS_MCP"
```

The `ref` pins canonical-hours' `server.json` at a commit, as `llo`, `mache`
and `rosary` are pinned, so `task cluster:resolve` fetches, pins and
regenerates it anywhere, the way it does the other three inputs. The gateway
never reads the `ref`: `gateway/gateway.json` is written from the backend
`cluster.lock.toml` records.

`task cluster:resolve` reads canonical-hours' `server.json`
`_meta.art.cloister/v1.groups[]` (one group, name `canonical-hours`,
empty `advertisedPrefix`) and derives a single `[[generatedBackends]]`
row, which takes the input's two bindings:

```toml
# cluster.lock.toml
[[generatedBackends]]
input = "canonical-hours"
name = "canonical-hours"
handlesPrefix = ""
stripPrefix = ""
claims = [ "get_board", "trigger_tick", "resolve_addressed_review_threads", "dismiss_stale_bot_reviews" ]
dynamicTools = true
urlBinding = "CANONICAL_HOURS_MCP_URL"
serviceBinding = "CANONICAL_HOURS_MCP"
requiresSession = true
```

canonical-hours runs on Node via eve, in no bundle of this cluster, so no
placement runs it. Under workerd the gateway reaches it through
`CANONICAL_HOURS_MCP`: `task cluster:toml` writes that binding and an
external service, `cloister.CANONICAL_HOURS_MCP`, into
`gateway/config.capnp` from the input's `serviceBinding`, as it writes
`LSP_MCP` for llo ([ADR-0075](../adr/0075-one-graph.md) §17). On
Cloudflare, which has no external services, it reaches it over HTTP at the
URL `urlBinding` names.

## Resolver requirement

A server's `server.json` names its tools, in a group of
`_meta.art.cloister/v1.groups[]`, a server with one group too. For a server
that names none, `cloister cluster resolve` warns and writes one row with no
prefix and no claims (`deriveGeneratedBackends`,
`cli/lib/cluster/resolve-inputs.mjs`), and `cloister cluster generate` refuses
it, by the check the gateway runs when it starts: a backend whose tools have
no common prefix must say which it claims
([ADR-0006](../adr/0006-derived-tool-schemas.md)). canonical-hours' tools have
no common prefix, so its `server.json` declares its one group and the names in
it.

## Required bindings

| Binding | Kind | Where | Purpose |
|---|---|---|---|
| `CANONICAL_HOURS_MCP` | service, to the external service `cloister.CANONICAL_HOURS_MCP` | [`gateway/config.capnp`](../../gateway/config.capnp), written from the input's `serviceBinding` | The workerd path. The config gives the service `127.0.0.1:0`, and no placement gives it an address, since canonical-hours runs in no bundle; a run on this host does (`task serve:local` gives `127.0.0.1:2000`, where `eve dev` listens by default) |
| `CANONICAL_HOURS_MCP_URL` | `text = "http://localhost:2000/mcp"` | [`wrangler.toml`](../../wrangler.toml) | The Cloudflare path. A text binding in a workerd config holds no http(s) URL (Inv 16 (e), [ADR-0075 §14](../adr/0075-one-graph.md)), so only `wrangler.toml` declares it |

`lint:binding-parity` holds each on its path, as its kind: the backend's
`serviceBinding` on workerd and its `urlBinding` on Cloudflare
([ADR-0090](../adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)
§8). Until it did, the backend named no service binding, so the workerd path
reached nothing, and no rail said so.

No vault slice today. canonical-hours' two mutating tools are gated
independently by its own `MCP_ACTION_TOKEN` default-deny check
(canonical-hours-49ba33) — cloister does not (yet) forward any
credential into that gate; a caller reaching canonical-hours' mutating
tools *through* cloister today needs `MCP_ACTION_TOKEN` unset-and-thus-
denied, or wired directly (not via cloister) with the header set.

## Verification

`task lint` runs the built gateway before a stand-in for each MCP server this
checkout declares, and a caller a lease admits is listed every tool,
canonical-hours' four among them (`gen/test/emit-workerd-code.test.mjs`).

To call the real one, start it (`task dev` in its checkout), start the gateway
on this machine, and call `get_board` through the harness shim, which signs
the call ([Auth](../integration/mcp-client.md#auth-every-call-carries-a-lease)):

```sh
curl -s -X POST http://127.0.0.1:8799/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_board","arguments":{}}}' | jq
```

## Cross-references

- [ADR-0002](../adr/0002-edge-router-protocol-agnostic-backends.md) — protocol-agnostic backend dispatch
- [ADR-0006](../adr/0006-derived-tool-schemas.md) — dynamic tools + the prefix-or-claims requirement this doc's gap exercises
- [ADR-0007](../adr/0007-interlace-substrate.md) / [docs/security/threat-model.md](../security/threat-model.md) — the lease every call carries
- `leyline-schema-spec/mcp-tool/v1/wire/meta-groups.md` — the `_meta.art.cloister/v1.groups[]` wire spec canonical-hours' `server.json` now opts into
- Tracking bead `canonical-hours-f17ca7` — this onboarding + the resolver-requirement discovery
