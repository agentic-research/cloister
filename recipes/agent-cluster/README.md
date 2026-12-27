# Recipe: `agent-cluster`

The full identity-on cloister deployment. cloister-router + notme +
mache + rosary, with the well-known discovery surface enabled and
rosary's `rsry_*` tools on `/mcp`.

## Operator surface

After scaffolding, edit `cluster.toml` — the operator-readable
declaration of bundles, connections, storage, inputs (mache, rosary and notme),
and routes. Three files are generated from it and ship in the scaffold: the
gateway's directory, `gateway/` (its declaration, `gateway.json`, and the
workerd config its image serves, `config.capnp`), and `cluster.compose.yaml`.
After each edit, run `cloister cluster generate` to rewrite them. It checks the
declaration with the reader the gateway uses, and leaves the files alone if a
check fails.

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

mache, rosary and notme are inputs, so their bundles run the images those
projects publish. `cluster.lock.toml` pins each by digest, and `task up` pulls
the ones that are missing. `task pull` fetches them beforehand, and asks first.

The gateway's own image is published nowhere. Build it in the cloister checkout
with `task image:load`, which loads it as `cloister:0.1.0`, the name
`cluster.toml` gives it ([Ship it as a container](https://github.com/agentic-research/cloister/blob/main/GETTING-STARTED.md#9-ship-it-as-a-container)).
`task up` refuses to start without it. The relay that presents mache's port to
the gateway, `mache.mcp`, runs the same image
([ADR-0091](https://github.com/agentic-research/cloister/blob/main/docs/adr/0091-a-port-served-on-loopback-alone-is-presented-by-its-placement.md)).

mache and rosary are given one directory of yours, at `/work`: the one
`CLOISTER_WORKSPACE` names, or the scaffold itself when that is unset. Name the
checkout they are to work on. `task up` runs both as that directory's owner, so
what they write there is yours, and it says who that is
([ADR-0078 §3](https://github.com/agentic-research/cloister/blob/main/docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)).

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

This recipe's bundles. Per-bundle tier + transport + purpose definitions
live in
[`docs/reference/bundle-topology.md`](https://github.com/agentic-research/cloister/blob/main/docs/reference/bundle-topology.md);
this table is the recipe-specific subset + the "why it's here" rationale.

| Bundle           | Tier        | Why it's in this recipe                                      |
| ---------------- | ----------- | ------------------------------------------------------------ |
| `cloister-router` | hypervisor  | Gateway + DO state (BeadStore, TrustStore, BlobStore)        |
| `notme-identity` | hypervisor  | Signet master CA, lease cert mint                            |
| `mache`          | cluster     | Code intelligence (`mache_*` MCP tools)                      |
| `rosary`         | cluster     | Bead orchestrator (`rsry_*` MCP tools, agent dispatch)       |

MCP backends advertised on `/mcp`:

- `bead_*` — DO-backed BeadStore
- `mache_*` — mache's tools, as its `server.json` names them, through the
  gateway's connection to it, `MACHE_MCP`
- `rsry_*` — rosary's tools, as its `server.json` names them, through the
  gateway's connection to it, `ROSARY_BUNDLE`. rosary serves MCP over HTTP on
  port 8383, which the compose file publishes on no address of your machine.

Non-MCP tenants:

- `/.well-known/interlace/index.json` — ADR-0007 discovery
- `/interlace/peers/{fp}` — selective-disclosure stream (ADR-0007 §11)
- `/.well-known/openid-configuration`, `jwks.json`, `webfinger`, `nostr.json` and `/oauth/token` — the identity bridge (OIDC + WebFinger + Nostr NIP-05)
- `/.well-known/mcp-registry/v0.1/*` — MCP Registry surface (ADR-0016)
- `/identity/*` — serviceBindingProxy → notme

## What's NOT included

- No `lsp_*` / `reparse` / `enrich` / `status` from ley-line-open's
  daemon. The [`rosary-dev`](https://github.com/agentic-research/cloister/blob/main/recipes/rosary-dev/README.md) recipe declares
  them.
- No `/v2/*` OCI Distribution registry. Add `kind = (ociRegistry = void)`
  to enable.

## When to pick it

- You want the authenticated agent dispatch path (lease cert minted by
  notme → request signed by Ed25519 cert → cloister verifies and
  upserts attestation rows in TrustStore).
- You're testing the full `peer_attestations` + selective-disclosure
  flow end-to-end.
- You're integrating an external agent platform that expects an OIDC
  discovery doc + JWK Set.

For a smaller starting point with no identity surface, see
[`oss-launch-minimal`](https://github.com/agentic-research/cloister/blob/main/recipes/oss-launch-minimal/README.md).

For full ART development (adds LLO lsp tools on top of this), see
[`rosary-dev`](https://github.com/agentic-research/cloister/blob/main/recipes/rosary-dev/README.md).

## Next steps after `cloister init --recipe agent-cluster`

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

## What the gateway is given

The gateway's connections to notme-identity, mache and rosary are the env
rows `cloister-router` declares: `NOTME`, `MACHE_MCP` and `ROSARY_BUNDLE`.
`cloister cluster generate` writes the address of each into
`cluster.compose.yaml`, on workerd's command line, and under workerd a
backend reaches its peer through that binding. `MACHE_MCP_URL` and
`ROSARY_MCP_URL`, which the routes also name, are the URLs the Cloudflare
deployment reaches them by. A workerd config holds no URL:
`gateway/config.capnp` binds `ROSARY_MCP_URL`, which the gateway's code reads
by name, to empty text, and does not bind `MACHE_MCP_URL`, which the
declaration names for Cloudflare alone.

`INTERLACE_MASTER_PUBKEY`, the master public key (notme's CA), is the text
`[gateway.actor].pubkeyBinding` names. `cloister cluster generate` writes it
into `gateway/config.capnp` as a value of the gateway's configuration: taken
from `cloister-router`'s environment when the bundle declares an env row of
that name, and empty text when it declares none, as this recipe does
(ADR-0090 §5, §8).
