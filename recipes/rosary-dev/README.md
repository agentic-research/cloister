# Recipe: `rosary-dev`

Full ART development cluster: a smaller form of the cluster the repository
root declares in `cluster.toml` — the bead store, mache, rosary,
ley-line-open's tools and the identity routes. Pick this when you want the
surface the cloister authors use day-to-day.

## Operator surface

After scaffolding, edit `cluster.toml` — the operator-readable
declaration of bundles, connections, storage, inputs (mache, rosary, notme and
ley-line-open), and routes. Three files are generated
from it and ship in the scaffold: the gateway's directory, `gateway/` (its
declaration, `gateway.json`, and the workerd config its image serves,
`config.capnp`), and `cluster.compose.yaml`. After each edit, run
`cloister cluster generate` to rewrite them. It checks the declaration
with the reader the gateway uses, and leaves the files alone if a check
fails.

The scaffold also has a lock, `cluster.lock.toml`: for each input, the digest of
the `server.json` its ref names, the image that document publishes, and the
backends it declares. After you add, edit or remove an input, run
`cloister cluster resolve`, which reads each input's `server.json` and writes
the lock again, and then `cloister cluster generate`, which refuses a lock
that is not `cluster.toml`'s
([ADR-0026](https://github.com/agentic-research/cloister/blob/main/docs/adr/0026-tool-composition-model.md), amended 2026-12-27).

`cloister cluster up` refuses a `cluster.compose.yaml` that
`cluster.toml` no longer renders. The gateway runs what `gateway/`
declares: `cluster.compose.yaml` gives the directory to `cloister-router`,
read-only, at `/etc/cloister`, where the image's command serves
`config.capnp` ([ADR-0090](https://github.com/agentic-research/cloister/blob/main/docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)). `cloister cluster generate` renders the config
from the template in the cloister checkout it runs from, and the gateway
refuses to start on an image built from another template.

## The images it runs

mache, rosary, notme and ley-line-open are inputs, so their bundles run the
images those projects publish. `cluster.lock.toml` pins each by digest, and
`task up` pulls the ones that are missing. `task pull` fetches them beforehand,
and asks first.

The gateway's own image is published nowhere. Build it in the cloister checkout
with `task image:load`, which loads it as `cloister:0.1.0`, the name
`cluster.toml` gives it ([Ship it as a container](https://github.com/agentic-research/cloister/blob/main/GETTING-STARTED.md#9-ship-it-as-a-container)).
`task up` refuses to start without it. The relay that presents mache's port to
the gateway, `mache.mcp`, runs the same image
([ADR-0091](https://github.com/agentic-research/cloister/blob/main/docs/adr/0091-a-port-served-on-loopback-alone-is-presented-by-its-placement.md)).

mache, rosary and ley-line-open's daemon are given one directory of yours, at
`/work`: the one `CLOISTER_WORKSPACE` names, or the scaffold itself when that is
unset. Name the checkout they are to work on. `task up` runs each as that
directory's owner, so what they write there is yours, and it says who that is
([ADR-0078 §3](https://github.com/agentic-research/cloister/blob/main/docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)).
The daemon parses all of it each time it starts, which takes a while for a large
checkout ([what it took for cloister's](https://github.com/agentic-research/cloister/blob/main/docs/tenants/llo-mcp.md#run-it)).

## Before it admits a call

The gateway checks a lease on every call to `/mcp`, and no row of
`cluster.toml` turns that off
([ADR-0053](https://github.com/agentic-research/cloister/blob/main/docs/adr/0053-lease-gate-authority-resolution.md)). It admits
one once it is given the public key of the authority that issues the leases, as
an env row `INTERLACE_ROOT_PUBKEY` of `cloister-router`. The authority here is
`notme-identity`, which makes its key when it starts, so this recipe can declare
none, and a scaffold refuses every call: HTTP 503 with JSON-RPC error `-32005`.
[CA bundle unavailable](https://github.com/agentic-research/cloister/blob/main/docs/deployment/cluster-in-a-pod.md#ca-bundle-unavailable-503-from-mcp)
says how to read the key and declare it, and what happens when notme makes
another.

## Before the identity surface answers

This recipe declares `wellKnownInterlace` and `wellKnownIdentityBridge`, which
publish the gateway's actor: its master public key and that key's fingerprint.
Both are gated on the fingerprint, and **every path of theirs returns 404
until it resolves** — including `POST /oauth/token`.

The fingerprint is `sha256:<hex>` over the cluster's master public key, so it
is derived rather than invented. A deployment whose master key is fixed sets
it as `[gateway.actor].fingerprint` in `cluster.toml`, which
`cloister cluster generate` writes into `gateway/gateway.json`. When the
declaration leaves it empty, the gateway reads its `INTERLACE_ACTOR_FP`
binding instead, which takes the value of an env row of that name on
`cloister-router` (ADR-0090 §5). The declared value wins when both are
present: an environment variable must not be able to repoint a committed
identity.

The key is the text of `INTERLACE_MASTER_PUBKEY`, the binding
`[gateway.actor].pubkeyBinding` names, which an env row of that name gives the
same way. It is the key the fingerprint names: with another, these routes
answer 503, and the gateway's log names both fingerprints. With none, the
discovery index publishes the fingerprint alone, and `jwks.json` and
`nostr.json` answer 503.

This recipe declares none of these values, so in a scaffold these routes 404
until you set a fingerprint. A cluster with none is in a legitimate state: it
publishes no identity, and the routes 404 by design.

## What's included

| Bundle           | Tier        | Why it's here                                                |
| ---------------- | ----------- | ------------------------------------------------------------ |
| `cloister-router` | hypervisor  | The MCP edge, and the Durable Objects that hold its state |
| `notme-identity` | hypervisor  | Signet master CA, lease cert mint                            |
| `mache`          | cluster     | Code intelligence (`mache_*` MCP tools)                      |
| `rosary`         | cluster     | Bead orchestrator (`rsry_bead_*` MCP tools, agent dispatch)  |
| `llo`            | cluster     | ley-line-open's daemon: the workspace, parsed (`query`, `find_defs`, `propose`) |

MCP backends advertised on `/mcp`:

- `bead_*` — DO-backed BeadStore (intra-cluster, no external upstream)
- `lsp_*`, `sheaf_*`, `hdc_*`, `query`, `status` and the other tools of
  ley-line-open's daemon, as its `server.json` names them, through the
  gateway's connection to it, `LSP_MCP`
- `mache_*` — mache's tools, as its `server.json` names them, through the
  gateway's connection to it, `MACHE_MCP`
- `rsry_*` — rosary's tools, as its `server.json` names them, through the
  gateway's connection to it, `ROSARY_BUNDLE`

Plus the non-MCP tenants:

- `/.well-known/interlace/index.json` — ADR-0007 discovery
- `/interlace/peers/{fp}` — selective-disclosure stream (ADR-0007 §11)
- `/.well-known/openid-configuration`, `jwks.json`, `webfinger`, `nostr.json` and `/oauth/token` — the identity bridge (OIDC + WebFinger + Nostr NIP-05)
- `/v2/*` — an OCI registry (OCI Distribution Spec): anyone pulls, and a push
  needs a lease
- `/.well-known/mcp-registry/v0.1/*` — MCP Registry surface (ADR-0016)

## What's NOT included

- No companion/leylineNet backends — the router reaches rosary, mache,
  ley-line-open's daemon and notme-identity over HTTP, each by a connection.
- No vault route, and no credential: the recipe declares no service for the
  vault to hold one for.
- No off-platform peering / CF-Tunnel wiring.

## When to pick it

- You're hacking on cloister itself.
- You want rosary's `rsry_*` tools behind the gateway.
- You want mache structural search wired into your editor.

For the smallest cluster, see
[`oss-launch-minimal`](https://github.com/agentic-research/cloister/blob/main/recipes/oss-launch-minimal/README.md).

For the same identity surface and rosary without the LLO tools or the OCI
registry, see [`agent-cluster`](https://github.com/agentic-research/cloister/blob/main/recipes/agent-cluster/README.md).

## See also

- [`docs/reference/bundle-topology.md`](https://github.com/agentic-research/cloister/blob/main/docs/reference/bundle-topology.md) — canonical per-bundle reference (tier + transport + purpose)
- [`docs/reference/backend-kinds.md`](https://github.com/agentic-research/cloister/blob/main/docs/reference/backend-kinds.md) — canonical `Backend.kind` enum reference

## Next steps after `cloister init --recipe rosary-dev`

```sh
cd <out>
task up                  # runs cluster.compose.yaml (cloister cluster up --dir .)
task down                # stops it; the volumes stay
task down -- --destroy   # stops it and removes the volumes
```

The cluster is named after its directory, or as `cloister init --name` says, and
compose keeps its state under that name.
The gateway is published on `127.0.0.1:8787`, or on the port given to
`cloister init --port`. After editing `cluster.toml`, run
`cloister cluster generate`: `task up` refuses a `cluster.compose.yaml` that
`cluster.toml` no longer renders.
