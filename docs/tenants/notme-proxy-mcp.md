# notme-proxy (cloister-companion)

**Not a tenant on the public face.** Every other page in this directory
describes a surface a caller can reach. `notme-proxy` is the opposite: it is
for calls on their way *out*, and nothing outside the cluster addresses it. It
has a page here because `lint:tenant-docs` asks for one of each service in
[`cluster.compose.yaml`](../../cluster.compose.yaml).

The root cluster runs it, and no route or backend it declares sends it a
request yet: a call of a backend whose kind is `udsForward` or `leylineNet`
would go through it
([backend kinds](../reference/backend-kinds.md)), and the root declares none.
The gateway's other calls out leave from workerd itself: an MCP upstream's
through its binding, and the vault's to a provider.

It fills two roles, both stated in the bundle's `hypervisorRationale` in
[`cluster.toml`](../../cluster.toml):

1. **UDS bridge for workerd.** Requests carrying `X-Cloister-Transport: uds`
   are handed to this bundle, which dials the socket the request names
   (`X-Cloister-Socket-Path`), so one binding reaches any socket (ADR-0051).
   A bundle it dials has it as a caller: the `notme-proxy → rosary`
   connection in `cluster.toml` (`rosary-socket`, read under its env row
   `ROSARY_SOCKET`) says so, and is what mounts rosary's socket directory
   into this bundle's container (ADR-0075 §5, §11). Nothing in this
   repository's manifest sends it such a request yet: the gateway reaches
   rosary through `ROSARY_BUNDLE`, a binding to an external service at the
   socket the connection targets, `unix:/run/cloister-uds/rosary/rosary.sock`
   under compose. workerd dials a socket itself; this bundle is for the one a
   request names (ADR-0075 §14).
2. **mTLS forward proxy holding the bridge cert.** It holds the bridge
   certificate and its private key in process memory and presents them on
   outbound TLS, so **no Worker ever holds a credential** — the two-plane
   model from notme/proxy. Per ADR-0047, bundle identity is the vault's unit;
   the credential lives with the mediator, not the workload.

## Declaration

```toml
[[bundles]]
kind = "external"
name = "notme-proxy"
tier = "hypervisor"

  [bundles.external]
  ipcSocket = "/run/cloister-uds/companion.sock"

  [[bundles.external.env]]
  connection = "rosary-socket"
  name = "ROSARY_SOCKET"

  [[bundles.ports]]
  appProtocol = "art.http"
  expose = "cluster"
  name = "ipc"
  socket = "/run/cloister-uds/companion.sock"
```

One connection reaches it, and it is the only one. The gateway reads its
address under the env row `COMPANION`, bound to it:

```toml
[[connections]]
appProtocol = "art.http"
from = "cloister-router"
name = "companion"

  [[connections.targets]]
  bundle = "notme-proxy"
  env = "compose"
  port = "ipc"
```

Per the ADR-0005 amendment, cloister ↔ companion is **plain capnp IPC with no
AEAD** — both ends are inside the trust boundary, so the wire encryption that
protects companion ↔ backend would be protecting a hop that never leaves the
host. `src/wire/codec.ts` is the cloister-side codec. The port is
labelled `art.http` because the gateway sends that capnp in an HTTP body
(ADR-0075 §12).

## Why hypervisor tier

The three-criterion test (ADR-0011) is satisfied on all three counts, and the
`hypervisorRationale` field records it because Inv 3 of
`lint:bundle-isolation` refuses a hypervisor bundle that does not:

| Criterion | Why it holds |
|---|---|
| Mediates trust | Holds the bridge cert + key and presents them on outbound TLS |
| Blast radius | Its compromise reaches **every upstream the cluster can reach** |
| Singleton | One socket, one cert, one per host |

## Operational notes

- **Singleton, deliberately.** Pool-based load balancing across companions is
  a separate primitive and is deferred to ADR-0008; Interlace itself is
  per-relationship, not pool-aware.
- **Its image is notme's to name.** `cluster.toml` declares none: notme's
  `server.json` says which of its images runs this bundle, and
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
