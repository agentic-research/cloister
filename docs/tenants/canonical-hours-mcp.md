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
group covering all four tools, with no prefix, so each is listed by its own
name (see "Resolver requirement" below).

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
empty `advertisedPrefix`) and writes one `[[generatedBackends]]` row
into the lock: the group's names as its `claims`, no prefix, and the
input's two bindings.

canonical-hours runs on Node via eve, in no bundle of this cluster, so no
placement runs it, and `cloister cluster generate` and `cluster up` say so.
Under workerd the gateway reaches it through
`CANONICAL_HOURS_MCP`: `task cluster:toml` writes that binding and an
external service, `cloister.CANONICAL_HOURS_MCP`, into
`gateway/config.capnp` from the input's `serviceBinding`
([ADR-0075](../adr/0075-one-graph.md) §17). On Cloudflare, which has no
external services, it reaches it over HTTP at the URL `urlBinding` names.

## Resolver requirement

A server's `server.json` names its tools, in a group of
`_meta.art.cloister/v1.groups[]`, a server with one group too. The gateway must
be able to tell a call to be a server's by its name, before it has asked the
server for its tools, so a backend whose tools have no common prefix says which
it claims ([ADR-0006](../adr/0006-derived-tool-schemas.md)). canonical-hours'
tools have none, so its `server.json` declares its one group and the names in
it. A server that names no tools is given a prefix, its input's name: this one's
would be listed as `canonical-hours_<tool>`
([ADR-0026](../adr/0026-tool-composition-model.md), amended 2026-12-27).

## How the gateway reaches it

`[inputs.canonical-hours]` in [`cluster.toml`](../../cluster.toml) names two
bindings. Under workerd the gateway asks the service `CANONICAL_HOURS_MCP`. No
placement gives that an address, since canonical-hours runs in no bundle, and
`task serve:local` gives it the one `eve dev` listens at by default. On
Cloudflare, where there is no such service, the gateway asks the URL
`CANONICAL_HOURS_MCP_URL` holds in [`wrangler.toml`](../../wrangler.toml)
([which it takes](../reference/backend-kinds.md#the-peer-a-backend-names)).

The gateway sends canonical-hours no credential.
`resolve_addressed_review_threads` and `dismiss_stale_bot_reviews` ask each
caller for canonical-hours' own `MCP_ACTION_TOKEN`, and refuse a call without it
(canonical-hours-49ba33), so through the gateway each is refused. To use them,
ask canonical-hours itself, with the token.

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
