# Recipe: `rosary-dev`

Full ART development cluster: a smaller form of the cluster the repository
root declares in `cluster.toml` — bead + mache + lsp + lifecycle +
identity. Pick this when you want the surface the cloister authors use
day-to-day.

## Operator surface

After scaffolding, edit `cluster.toml` — the operator-readable
declaration of bundles, connections, storage, inputs (e.g. `[inputs.llo]` for
the ley-line-open language server), and routes. Two files are generated
from it and ship in the scaffold: `gateway/gateway.json`, the gateway's
declaration, and `cluster.compose.yaml`. After each edit, run
`cloister cluster generate` to rewrite them. It checks the declaration
with the reader the gateway uses, and leaves the files alone if a check
fails. `cloister cluster up` refuses a `cluster.compose.yaml` that
`cluster.toml` no longer renders. The gateway image does not read a
scaffold's `gateway/gateway.json` yet: it runs cloister's own
declaration, which it was built with
([ADR-0090](../../docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)).

## Before the identity surface answers

This recipe declares `wellKnownInterlace`, `wellKnownIdentityBridge`, and
`disclosure`. All of them are gated on the actor fingerprint, and **every one
returns 404 until it resolves** — including `POST /oauth/token`.

The fingerprint is `sha256:<hex>` over the cluster's master public key, so it
is derived rather than invented. A deployment whose master key is fixed sets
it as `[gateway.actor].fingerprint` in `cluster.toml`, which
`cloister cluster generate` writes into `gateway/gateway.json`. When the
declaration leaves it empty, the gateway reads its `INTERLACE_ACTOR_FP`
binding instead. The declared value wins when both are present: an
environment variable must not be able to repoint a committed identity.

A scaffold's gateway reads neither yet, so in a scaffold these routes 404.
It runs cloister's own declaration, which the image was built with (see
"Operator surface"), and the image's config binds `INTERLACE_ACTOR_FP` to
empty text. The gateway reads the scaffold's `gateway/` directory once
ADR-0090's second slice is built (§2, §4), and takes `INTERLACE_ACTOR_FP`
from an env row of that name on `cloister-router` once its third is (§5).

A cluster with neither set is in a legitimate state: it publishes no
identity, and the routes 404 by design.

## What's included

| Bundle           | Tier        | Why it's here                                                |
| ---------------- | ----------- | ------------------------------------------------------------ |
| `cloister-router` | hypervisor  | Gateway + Durable Object state (BeadStore, TrustStore, BlobStore) |
| `notme-identity` | hypervisor  | Signet master CA, lease cert mint                            |
| `mache`          | cluster     | Code intelligence (`mache_*` MCP tools)                      |
| `rosary`         | cluster     | Bead orchestrator (`rsry_bead_*` MCP tools, agent dispatch)  |

MCP backends advertised on `/mcp`:

- `bead_*` — DO-backed BeadStore (intra-cluster, no external upstream)
- `lsp_*` + `reparse` / `enrich` / `status` — leyline LLO daemon (`LLO_MCP_URL`)
- `mache_*` — mache code intelligence (`MACHE_MCP_URL`, dynamic tools)

Plus the non-MCP tenants:

- `/.well-known/interlace/index.json` — ADR-0007 discovery
- `/interlace/peers/{fp}` — selective-disclosure stream (ADR-0007 §11)
- `/.well-known/identity-bridge` — OIDC + WebFinger + Nostr NIP-05
- `/v2/*` — OCI Distribution Spec registry (read-only Phase 1)
- `/.well-known/mcp-registry/v0.1/*` — MCP Registry surface (ADR-0016)

## What's NOT included

- No companion/leylineNet backends — the router reaches rosary on a unix
  socket, and mache and notme-identity over HTTP, each by a connection.
- No vault-slice bindings — credentials still flow through env vars
  (ADR-0010 enforcement work in flight).
- No off-platform peering / CF-Tunnel wiring.

## When to pick it

- You're hacking on cloister itself.
- You want a working `rsry_bead_*` MCP surface against a real Dolt-backed store.
- You want mache structural search wired into your editor.

For "the smallest cluster that does something useful" pick
[`oss-launch-minimal`](../oss-launch-minimal/README.md) instead.

For the full identity story (notme + companion + signing surface), see
[`agent-cluster`](../agent-cluster/README.md).

## See also

- [`docs/reference/bundle-topology.md`](../../docs/reference/bundle-topology.md) — canonical per-bundle reference (tier + transport + purpose)
- [`docs/reference/backend-kinds.md`](../../docs/reference/backend-kinds.md) — canonical `Backend.kind` enum reference

## Next steps after `cloister init --recipe rosary-dev`

```sh
cd <out>
task up                  # runs cluster.compose.yaml (cloister cluster up --dir .)
task down                # stops it; the volumes stay
task down -- --destroy   # stops it and removes the volumes
```

The gateway is published on `127.0.0.1:8787`, or on the port given to
`cloister init --port`. After editing `cluster.toml`, run
`cloister cluster generate`: `task up` refuses a `cluster.compose.yaml` that
`cluster.toml` no longer renders.
