# Recipe: `oss-launch-minimal`

The smallest cluster that demonstrates the substrate-as-MCP-proxy
pattern: the gateway with its bead store, and mache behind it. No identity
surface.

## Operator surface

After scaffolding, edit `cluster.toml` — the operator-readable
declaration of bundles, connections, storage, inputs (mache), and routes. Three
files are generated from it and ship in the scaffold: the gateway's directory,
`gateway/` (its declaration, `gateway.json`, and the workerd config its image
serves, `config.capnp`), and `cluster.compose.yaml`. After each edit, run
`cloister cluster generate` to rewrite them. It checks the declaration with the
reader the gateway uses, and leaves the files alone if a check fails.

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

mache is an input, so its bundle runs the image that project publishes.
`cluster.lock.toml` pins it by digest, and `task up` pulls it when it is
missing. `task pull` fetches it beforehand, and asks first.

The gateway's own image is published nowhere. Build it in the cloister checkout
with `task image:load`, which loads it as `cloister:0.1.0`, the name
`cluster.toml` gives it ([Ship it as a container](https://github.com/agentic-research/cloister/blob/main/GETTING-STARTED.md#9-ship-it-as-a-container)).
`task up` refuses to start without it. The relay that presents mache's port to
the gateway, `mache.mcp`, runs the same image
([ADR-0091](https://github.com/agentic-research/cloister/blob/main/docs/adr/0091-a-port-served-on-loopback-alone-is-presented-by-its-placement.md)).

mache is given one directory of yours, at `/work`: the one `CLOISTER_WORKSPACE`
names, or the scaffold itself when that is unset. Name the checkout it is to
work on. `task up` runs mache as that directory's owner, so what it writes there
is yours, and it says who that is
([ADR-0078 §3](https://github.com/agentic-research/cloister/blob/main/docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)).

## What's included

| Bundle           | Tier        | Why it's here                                        |
| ---------------- | ----------- | ---------------------------------------------------- |
| `cloister-router` | hypervisor  | The MCP edge, and the Durable Objects that hold its state |
| `mache`          | cluster     | Code intelligence (`mache_*` MCP tools)              |

MCP backends advertised on `/mcp`:

- `bead_*` — DO-backed BeadStore. Lets you exercise the full Durable
  Object dispatch path without any external service.
- `mache_*` — mache's tools, as its `server.json` names them, each group
  proxied by an `mcpProxy` backend. This is the canonical demonstration of
  cloister-as-MCP-Proxy-Server (ADR-0015).

## What's NOT included

- No `notme-identity` bundle, so no authority whose leases the gateway
  admits. It checks a lease on every call to `/mcp`, and no row of
  `cluster.toml` turns that off
  ([ADR-0053](https://github.com/agentic-research/cloister/blob/main/docs/adr/0053-lease-gate-authority-resolution.md)), so
  **a scaffold answers `/health` and refuses every call**: HTTP 503 with
  JSON-RPC error `-32005`. To admit one, add the bundle and the gateway's
  connection to it, `NOTME`, as [`agent-cluster`](https://github.com/agentic-research/cloister/blob/main/recipes/agent-cluster/README.md)
  declares them, and give the gateway the authority's key
  ([Before it admits a call](https://github.com/agentic-research/cloister/blob/main/recipes/agent-cluster/README.md#before-it-admits-a-call)).
- No `actor.fingerprint`: Interlace discovery is off.
- No `rosary` orchestrator — `rsry_*` tools are NOT advertised.
- No `lsp_*` / `reparse` / `enrich` / `status` from leyline LLO.
- No identity bridge (OIDC, WebFinger, NIP-05), no `/v2/*` OCI registry,
  no selective-disclosure endpoint, no MCP Registry surface.
- No companion / leyline-net wires.

## When to pick it

- You want to read the cloister codebase top-down and need a working
  cluster that fits in your head.
- You want the smallest declaration to start your own cluster from.

For the full identity story (notme + the signing surface) with rosary, see
[`agent-cluster`](https://github.com/agentic-research/cloister/blob/main/recipes/agent-cluster/README.md).

For the full ART development surface (bead + mache + lsp + lifecycle +
identity), see [`rosary-dev`](https://github.com/agentic-research/cloister/blob/main/recipes/rosary-dev/README.md).

## See also

- [`docs/reference/bundle-topology.md`](https://github.com/agentic-research/cloister/blob/main/docs/reference/bundle-topology.md) — canonical per-bundle reference (tier + transport + purpose)
- [`docs/reference/backend-kinds.md`](https://github.com/agentic-research/cloister/blob/main/docs/reference/backend-kinds.md) — canonical `Backend.kind` enum reference

## Next steps after `cloister init --recipe oss-launch-minimal`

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
