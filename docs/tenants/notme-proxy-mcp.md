# notme-proxy (cloister-companion)

**Not a tenant on the public face, and this repository's cluster does not run
it.** Every other page in this directory describes a surface a caller can
reach. A *companion* is for calls on their way *out*: the gateway hands it a
call that must leave by something workerd does not do, and nothing outside the
cluster addresses it ([ADR-0005](../adr/0005-internal-wire-leyline-net.md)).
`notme-proxy` is notme's.

A call goes through one when its backend's kind is `udsForward` or
`leylineNet` ([backend kinds](../reference/backend-kinds.md)).
[`cluster.toml`](../../cluster.toml) declares no such backend. The gateway's
calls leave from workerd itself: an MCP upstream's through its binding, a unix
socket's too ([ADR-0075 §14](../adr/0075-one-graph.md)), and the vault's to a
provider. So this page is how a cluster that needs a companion declares one.

It fills two roles:

1. **UDS bridge for workerd.** Requests carrying `X-Cloister-Transport: uds`
   are handed to this bundle, which dials the socket the request names
   (`X-Cloister-Socket-Path`), so one binding reaches any socket (ADR-0051).
   workerd dials a socket its config fixes; this bundle is for the one a
   request names.
2. **mTLS forward proxy holding the bridge cert.** It holds the bridge
   certificate and its private key in process memory and presents them on
   outbound TLS, so **no Worker ever holds a credential** — the two-plane
   model from notme/proxy. Per ADR-0047, bundle identity is the vault's unit;
   the credential lives with the mediator, not the workload.

## What notme's image needs first

At the version this repository pins, `notme-proxy` cannot serve the
declaration below ([ADR-0076](../adr/0076-companion-bridge-credential.md),
amended 2026-12-27):

- it ends at start unless `--cert` and `--key` name a bridge certificate and
  its key, and no field of `cluster.toml` gives a bundle either;
- a unix socket it makes is open to its own user alone, and its image runs as
  another user than the gateway's.

Any program can be the companion. What the gateway asks of one is an HTTP POST
whose body is a capnp `ToolCall`, answered with a `ToolResult`
([`wire/cloister.capnp`](../../wire/cloister.capnp)), and, for `udsForward`,
that it dials the socket two headers name. `task companion:stub` runs one for
development.

## Declaration

The companion, a tool that takes capnp calls on a unix socket, and the
connections between them. The companion's connection to the tool is what mounts
the tool's socket directory into the companion's container (ADR-0075 §5, §11):

```toml
[[bundles]]
description = "cloister-companion — UDS bridge for workerd (X-Cloister-Transport: uds) and mTLS forward proxy holding the bridge cert"
hypervisorRationale = "Holds the bridge cert + private key in process memory and presents them on outbound TLS, so no Worker ever holds a credential (notme/proxy README, two-plane model). Every attested egress and every dial of a socket a request names transits this bundle, so it mediates trust and its compromise blast radius is every upstream it reaches. Singleton per host: one socket, one cert. Three-criterion test per ADR-0011; companion role per ADR-0005 (cloister-46fc1a, cloister-4cdba5)."
kind = "external"
name = "notme-proxy"
tier = "hypervisor"

[bundles.external]
args = [ "--listen", "unix:/run/cloister-uds/companion/companion.sock" ]
executionMode = "process"
executionModeRationale = "It holds the bridge credential and mediates every attested egress. It already listens on TCP (--listen), which is how a guest is handed a channel (confinement/v1 §6). It needs, to run as a guest: its outbound mTLS through the broker (ley-line-open-e2c5ce); a path for the bridge credential into a guest (ADR-0076, Part B); its dial to the tool joined across placements until the tool is a guest too; a service run with no wall-clock ceiling (ley-line-open-e6b1bb); and its entryPoint declared (cloister-701b33)."
ipcSocket = "/run/cloister-uds/companion/companion.sock"

[[bundles.external.env]]
connection = "crumb-socket"
name = "CRUMB_SOCKET"

[[bundles.ports]]
appProtocol = "art.http"
expose = "cluster"
name = "ipc"
socket = "/run/cloister-uds/companion/companion.sock"

[[bundles]]
description = "A tool that takes capnp calls on a unix socket"
kind = "external"
name = "crumb"
tier = "cluster"

[bundles.external]
executionMode = "process"
executionModeRationale = "It needs, to run as a guest: its socket dialled across placements, through the broker (ley-line-open-e2c5ce)."
image = "crumb:0.1.0"
ipcSocket = "/run/cloister-uds/crumb/crumb.sock"

[[bundles.ports]]
appProtocol = "art.capnp-uds"
expose = "cluster"
name = "calls"
socket = "/run/cloister-uds/crumb/crumb.sock"

[[connections]]
appProtocol = "art.http"
from = "cloister-router"
minStrength = "capability"
name = "companion"

[[connections.targets]]
bundle = "notme-proxy"
env = "compose"
port = "ipc"

[[connections]]
appProtocol = "art.capnp-uds"
from = "notme-proxy"
minStrength = "capability"
name = "crumb-socket"

[[connections.targets]]
bundle = "crumb"
env = "compose"
port = "calls"
```

The name the gateway reads the companion's address under, an env row of the
gateway's own bundle, `cloister-router`:

```toml
[[bundles.external.env]]
connection = "companion"
name = "COMPANION"
```

And the backend, on the `/mcp` route. It names that row as the companion its
calls go through, and the socket the companion is to dial:

```toml
[[routes.mcp.backends]]
handlesPrefix = "crumb_"
kind = "udsForward"
name = "crumb"

[routes.mcp.backends.udsForward]
companionBinding = "COMPANION"
socketPath = "/run/cloister-uds/crumb/crumb.sock"

[[routes.mcp.backends.udsForward.tools]]
description = "Read one crumb."
inputSchemaJson = '{"type":"object","properties":{"id":{"type":"string"}},"required":["id"]}'
name = "crumb_get"
```

A gateway that also runs on Cloudflare gives `companionUrlBinding` too, the
variable in `wrangler.toml` that holds the companion's URL there.

Per the ADR-0005 amendment, cloister ↔ companion is **plain capnp IPC with no
AEAD** — both ends are inside the trust boundary, so the wire encryption that
protects companion ↔ backend would be protecting a hop that never leaves the
host. `src/wire/tool-call.ts` and `src/wire/tool-result.ts` are the
cloister-side codec. The companion's port is labelled `art.http` because the
gateway sends that capnp in an HTTP body (ADR-0075 §12).

## Why hypervisor tier

The three-criterion test (ADR-0011) is satisfied on all three counts, and the
`hypervisorRationale` field records it because Inv 3 of
`lint:bundle-isolation` refuses a hypervisor bundle that does not:

| Criterion | Why it holds |
|---|---|
| Mediates trust | Holds the bridge cert + key and presents them on outbound TLS |
| Blast radius | Its compromise reaches **every upstream it can reach** |
| Singleton | One socket, one cert, one per host |

## Operational notes

- **Singleton, deliberately.** Pool-based load balancing across companions is
  a separate primitive and is deferred to ADR-0008; Interlace itself is
  per-relationship, not pool-aware.
- **Its image is notme's to name.** The declaration above gives none: notme's
  `server.json` says which of its images runs a bundle of this name, and
  [`cluster.lock.toml`](../../cluster.lock.toml) pins it by digest
  ([ADR-0038](../adr/0038-derive-bundle-image-from-packages.md),
  [ADR-0083](../adr/0083-every-placement-runs-images-by-digest-resolved-for-you.md)).
- Tracked in beads `cloister-46fc1a` and `cloister-4cdba5`.

## What lives elsewhere

- The bridge-cert format, its single-use/ephemeral properties, and the
  `token capabilities ⊆ bridge cert capabilities` rule are signet's, in
  `docs/design/004-bridge-certs.md`.
- The GitHub-OIDC → bridge-cert exchange is notme's, in `action/action.yml`.
- The attested-egress trust surface is
  [`docs/security/threat-model.md`](../security/threat-model.md).
