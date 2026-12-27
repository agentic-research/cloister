# Tenancy model — reference

How the cloister substrate declares + enforces tenant boundaries.

**This page is the source of truth** for what a "tenant" means in
this substrate. ADR-0030 + ADR-0034 reference here; recipes link
here; the lint script (`lint:bundle-isolation`) enforces what this
page describes.

## Two existing tenancy primitives (in `manifest/cluster.capnp`)

The substrate has **TWO** tenancy concepts today. They serve different
purposes and compose; an operator declaring a multi-tenant deployment
uses both.

### 1. `InputSpec.tenancy` — per-input tenancy (ADR-0030 §A5)

Each `[inputs.X]` in `cluster.toml` may carry a `tenancy` table. Its
`host` names the bundle the input (a composable tool / skill / agent def,
per ADR-0026) runs in ([ADR-0089](../adr/0089-workerd-is-a-runtime-inside-a-placed-bundle.md) §5).

```toml
[inputs.llo]
ref = "github://agentic-research/ley-line-open@<SHA>"
version = "0.32.0"
urlBinding = "LLO_MCP_URL"
serviceBinding = "LSP_MCP"

  [inputs.llo.tenancy]
  host = "alice"           # the bundle this input runs in
  trustedTier = false      # alice is cluster-tier (not hypervisor-tier)
  sharesHostWith = []      # inputs that run in the same bundle (optional)
```

An input's host is read one way, by `inputHosts`
(`cli/lib/cluster/hosts.mjs`), for the parser, the compose emitter and
`lint:bundle-isolation`:

1. the bundle `tenancy.host` names, which must be a declared bundle;
2. otherwise the bundle of the input's own name, when one is declared;
3. otherwise none: the input runs outside the cluster, reached by a
   connection or a URL.

Nothing is read from a bundle's tier or from the order bundles are
declared in. Until 2026-12-08 an input with neither was placed in the
first hypervisor-tier bundle declared (ADR-0089 §5, amended).
`workerdId` and `sharesWorkerdWith` are retired: the parser refuses a
value in either and names the key to write.

`sharesHostWith` places no input. It says that each input it names runs
in the same bundle as this one, and the parser refuses it when one does
not. `trustedTier` is its host's tier: lint Inv 6 refuses `true` on an
input whose host is not hypervisor-tier or that runs in no bundle, and
refuses an input in a hypervisor-tier bundle that does not declare it.

`mode` is withheld: nothing read it, so the published schema leaves it out
and the parser refuses it, whatever its value (ADR-0030 §A5, amended
2026-12-21). Each shape it named is declared by a field that is read:
- co-located, sharing a process with the inputs of the same host: `host`
- in a process of its own (mache today): no `host`, and a bundle of the
  input's own name, or none when it runs outside the cluster
- once per tenant, the strongest isolation under ADR-0030 §D1: the bundle
  it runs in declares `perTenant = true` (Per-bundle tenancy, below)

ADR-0030 §A5 would take a default from the input's server.json
`_meta.art.cloister/v1.tenancy.default_mode`, which nothing reads.

### 2. `TenantDispatchRow` — per-tenant routing (ADR-0030 §A2)

The `tenantDispatch` route declares HOW external traffic reaches
each tenant's workerd. Each `[[routes.tenantDispatch.tenants]]`
entry pairs a tenant name with a routing predicate (SNI host or
path prefix) and a service binding.

```toml
[[routes]]
kind = "tenantDispatch"
path = "/"

  [[routes.tenantDispatch.tenants]]
  name = "alice"
  mode = "sni"
  matchValue = "alice.cluster.example"
  binding = "T_ALICE"      # service binding to alice's workerd

  [[routes.tenantDispatch.tenants]]
  name = "bob"
  mode = "path-prefix"
  matchValue = "/t/bob"
  binding = "T_BOB"
```

This is the routing table — it tells the substrate where to send
incoming requests. It does NOT declare what runs inside each
tenant's workerd; that's the per-input tenancy above.

An `sni` row's host is its tenant's whole: every request for it goes to that
tenant, at every path, before any other route of the gateway in front, so it
needs no entry in `ALLOWED_HOSTS`. For any other host the gateway answers only by
its own names: an address, `localhost`, the name its placement gives it and the
hosts `ALLOWED_HOSTS` holds. A `path-prefix` row is asked by one of those
([ADR-0002](../adr/0002-edge-router-protocol-agnostic-backends.md), amended
2026-12-26).

## How they compose

Per ADR-0034, the substrate's tenancy model is the COMPOSITION of
the two primitives:

1. `InputSpec.tenancy.host` declares **which bundle** an input runs
   in.
2. `TenantDispatchRow` declares **how external traffic reaches** a
   tenant's bundle, through its binding.
3. The two pair by name: a `TenantDispatchRow.name` is the name of the
   bundle its binding reaches, and an input runs in that bundle. The
   `binding` names an env row bound to a `[[connections]]` row whose
   target is the tenant's bundle (ADR-0075 §12).

The substrate enforces this composition via `lint:bundle-isolation`
**Invariant 7** (added by cloister-ce936e):

> Every `TenantDispatchRow.binding` MUST name an env row bound to a
> connection, and every bundle such a connection targets MUST be the
> host of at least one input, and have the row's `name` or run an
> instance for each tenant (`perTenant`, ADR-0075 §20). Mismatches
> surface at lint time, not at request time, and the message says which
> half failed.

An env row's name is unique only within its bundle, so a binding can
name env rows on more than one bundle. Inv 7 then holds every bundle
those connections target to the row, rather than guess which env row
the dispatcher reads. A cluster that declares no inputs is checked only
for the first half: that the binding resolves.

(Invariants 1-6 are documented in `lint/bundle-isolation.mjs`;
Inv 7 extends the existing tenancy-resolution machinery without
introducing a new concept.)

## What a multi-tenant deployment looks like

A minimal two-tenant cluster.toml (the router's own fields and each
bundle's `executionMode` are left out). Each tenant has a bundle of its
own here. Per Inv 7, a tenant row is named for the bundle it reaches, and
an input runs there, so tenants name their bundles after their tenant
identity:

```toml
[metadata]
name = "cloister-multi-tenant"
version = "0.1.0"

[[bundles]]
name = "cloister-router"
tier = "hypervisor"
kind = "external"
# ... (the dispatcher; one instance, hosts the tenantDispatch route)

  [[bundles.external.env]]
  name = "T_ALICE"            # the name the router reads alice's address under
  connection = "t-alice"

  [[bundles.external.env]]
  name = "T_BOB"
  connection = "t-bob"

[[bundles]]
name = "alice"                # the tenant row's name (Inv 7)
tier = "cluster"
kind = "external"

  [bundles.external]           # its image is the one its input's server.json names
  args = [ "serve", "--transport", "http", "--port", "${CLOISTER_PORT_mcp}" ]
  httpPort = 8383

  [[bundles.external.env]]
  name = "RSRY_BIND"
  value = "${CLOISTER_HOST_mcp}"

  [[bundles.external.env]]
  name = "RSRY_CONFIG"
  value = "/dev/null"

  [[bundles.ports]]
  name = "mcp"
  port = 8383
  appProtocol = "art.http"
  expose = "cluster"

[[bundles]]
name = "bob"                  # same convention; bob's rosary sidecar
tier = "cluster"
kind = "external"

  [bundles.external]           # its image is the one its input's server.json names
  args = [ "serve", "--transport", "http", "--port", "${CLOISTER_PORT_mcp}" ]
  httpPort = 8383

  [[bundles.external.env]]
  name = "RSRY_BIND"
  value = "${CLOISTER_HOST_mcp}"

  [[bundles.external.env]]
  name = "RSRY_CONFIG"
  value = "/dev/null"

  [[bundles.ports]]
  name = "mcp"
  port = 8383
  appProtocol = "art.http"
  expose = "cluster"

[[connections]]
from = "cloister-router"
name = "t-alice"
appProtocol = "art.http"

  [[connections.targets]]
  env = "compose"
  bundle = "alice"
  port = "mcp"

[[connections]]
from = "cloister-router"
name = "t-bob"
appProtocol = "art.http"

  [[connections.targets]]
  env = "compose"
  bundle = "bob"
  port = "mcp"

[inputs.alice]
ref = "github://agentic-research/rosary@<SHA>"
version = "0.8.1"
serviceBinding = "T_ALICE"
  [inputs.alice.tenancy]
  host = "alice"              # MUST be a declared bundle (Inv 6)
  trustedTier = false

[inputs.bob]
ref = "github://agentic-research/rosary@<SHA>"
version = "0.8.1"
serviceBinding = "T_BOB"
  [inputs.bob.tenancy]
  host = "bob"
  trustedTier = false

[[routes]]
kind = "tenantDispatch"
path = "/"
  [[routes.tenantDispatch.tenants]]
  name = "alice"              # the bundle T_ALICE reaches
  mode = "sni"
  matchValue = "alice.cluster.example"
  binding = "T_ALICE"
  [[routes.tenantDispatch.tenants]]
  name = "bob"
  mode = "path-prefix"
  matchValue = "/t/bob"
  binding = "T_BOB"
```

`cloister cluster resolve` reads each input's `server.json` and writes
`cluster.lock.toml`, which holds the digest of the image each tenant's bundle
runs. `cloister cluster generate` then renders the cluster from the two files,
and refuses a `cluster.toml` whose inputs the lock was not written for
([ADR-0026](../adr/0026-tool-composition-model.md), amended 2026-12-27).

The substrate's invariant chain:

- `TenantDispatchRow.name = "alice"` ⇔ the bundle its binding reaches is named `alice`, and `[inputs.alice]` runs there (`tenancy.host = "alice"`)
- The binding `T_ALICE` ↔ the router's env row `T_ALICE` ↔ its connection `t-alice` ↔ that connection's target, the bundle named `alice`
- Inv 6 verifies `host = "alice"` names a declared bundle, and that the input's `trustedTier` agrees with that bundle's tier
- Inv 7 verifies the dispatch row aligns: T_ALICE reaches the bundle named `alice`, and an input runs there
- Inv 8 verifies that any bundle with `perTenant = true` has a `tenantDispatch` route declared (existence check)
- Inv 9 verifies that a perTenant bundle is the target of a connection bound to an env row that a tenantDispatch row names as its binding (binding-correlation check)

The naming rule (a tenant row's name is the name of the bundle it
reaches) is what Inv 7 holds. An input's own name is free:
`[inputs.rsry-alice.tenancy] host = "alice"` runs it in alice's bundle.
A bundle named for something else (`rsry-alice` serving tenant
`alice`) fails Inv 7, unless it runs an instance for each tenant, the
per-bundle tenancy field below (`perTenant: Bool`,
`cloister-cedcf3`): alice's instance of `rsry` is `rsry-alice`, and what
Inv 7 holds is that an input runs in `rsry`.

Same chain for bob. Cross-tenant isolation = no naming collision +
no shared storage + no shared workerd binding.

## Why this isn't a third top-level table

Earlier drafts of ADR-0034 considered adding a `[[tenants]]` top-level
table. After investigating the existing schema, the cleaner answer is:
the two existing primitives (per-input `tenancy` + per-route
`TenantDispatchRow`) already declare what a `[[tenants]]` table would.
Adding a third primitive would over-engineer the substrate without
adding expressive power.

The lint enforces the composition rule. The recipe pattern
demonstrates it. New operators don't need to know about a third
table; they declare inputs + a dispatch route, and the substrate
handles the rest.

## Per-bundle tenancy — `perTenant: Bool` (shipped Phase 1)

`cloister-cedcf3` Phase 1 (2026-06-24) added `perTenant: Bool` to
`BundleSpec`. Operators declare a bundle as tenant-scoped by setting
`perTenant = true`, and the compose file runs it as one service per
`tenantDispatch` row that reaches it instead of one cluster-wide service
(`tenantInstances`, `cli/lib/cluster/connections.mjs`). Every other placement
(microVM, Kubernetes, Knative, Cloud Run) runs a bundle once, so the parser
refuses a perTenant bundle placed there, and `runtime plan` refuses one
([ADR-0078 §6](../adr/0078-needs-are-declared-once-every-placement-provides-them.md)).

> **Vault auth for a per-tenant bundle** is specified in
> [ADR-0047](../adr/0047-vault-bundle-identity.md): the bundle reaches a
> **per-bundle vault DO** (`idFromName(bundleId)`, ADR-0021) and authenticates
> with a verified **notme DPoP token** whose `scope` carries the tenant — the
> vault derives identity from the *verified* token, never a positional
> argument. The operator knob (`authMode = token` on the bundle's vault route)
> lands with that wiring; this section gains it then.

### Status

| Phase | Piece | Status |
|---|---|---|
| 1 | `perTenant: Bool` field on BundleSpec | ✓ shipped |
| 2 piece 1 | Inv 8 (perTenant requires tenantDispatch route) | ✓ shipped |
| 2 piece 3 | Inv 9 (binding-correlation: a connection reaches the perTenant bundle) | ✓ shipped |
| 2 piece 2 | emit-compose per-tenant container emission | ✓ first-cut shipped 2026-06-24, changed 2026-12-22 — service name `<bundle>-<tenant>` + per-tenant labels + `TENANT_ID`/`TENANT_MODE`/`TENANT_MATCH_VALUE` env. Compose names the container within the cluster's project (ADR-0078 §7). Before, it was named `cloister-<bundle>-<tenant>` on the whole engine, so two clusters with the same bundle and tenant could not both run. |
| 3 piece 1 | per-tenant ipcSocket fanout (container `TENANT_SOCKET` env) | ✓ shipped 2026-06-24, path changed 2026-11-19 — each tenant's instance binds the bundle's socket file in a directory of the tenant's own (`<dir>/<tenant>/<file>`), handed to it as `TENANT_SOCKET`. That directory is a volume mounted into that instance and the bundles whose connection reaches that tenant, and into no other tenant's container (ADR-0075 §5, §12). Before, the tenant was a tag in the file name and every instance shared one directory, so one tenant's instance could open another's socket. |
| 3 piece 3 | per-tenant env rewriting (caller side) | ✓ shipped 2026-06-24, changed 2026-12-03 — a connection to a perTenant bundle reaches the one tenant named by the one env row bound to it, which exactly one dispatch row names as its binding, and that env var holds the tenant's socket, or, since 2026-12-27, the instance's name and port (§20). Anything else is unaddressed, and emit-compose refuses the cluster (ADR-0075 §12). Before, a wire whose binding several dispatch rows shared was handed the bundle's declared `ipcSocket`, where no tenant's instance binds. |
| 3 piece 2 | per-tenant state | ✓ shipped 2026-06-24, changed 2026-12-08 — a perTenant bundle that declares `state` keeps one per tenant, `<state>-<tenant>`, a named volume each tenant's container mounts at `/data` (ADR-0078 §4). Offboarding a tenant removes one volume. Before, every tenant's container was given `cloister-do-<bundle>-<tenant>` at the cluster's `[storage]` path whether the bundle kept anything or not; `state = "cloister-do-<bundle>"` keeps those volumes, and the parser names that line when it refuses `[storage]`. |

### Inv 9 binding-correlation chain

```
[[routes.tenantDispatch.tenants]] row.binding
    │
    │  (same string)
    ▼
[[bundles.external.env]] name, on any bundle
    │
    │  connection = ...
    ▼
[[connections]] row from that bundle
    │
    │  [[connections.targets]] bundle = ...
    ▼
[[bundles]] (perTenant = true)
```

Without every link, Inv 8 OR Inv 9 fails at lint time:

| Failure | Lint catches |
|---|---|
| No `tenantDispatch` route exists | Inv 8 — "NO tenantDispatch route" |
| Route exists, but its bindings don't reach the perTenant bundle | Inv 9 — "is the target of no connection bound to an env row named by a tenantDispatch row's binding" |
| Route + connection exist, but no input runs in the bundle reached, or it is neither named for the row nor `perTenant` | Inv 7 (separate chain, for the per-input tenancy primitive) |

### Reaching one tenant (ADR-0075 §12)

A perTenant bundle with tenants runs one container per tenant,
`<bundle>-<tenant>`. Each binds its socket, if it serves one, in a
directory of its own. A connection to it reaches one tenant: the one
whose `tenantDispatch` row names, as its binding, the one env row bound
to the connection. The dispatcher names a tenant the same way, by
binding, so a caller that reaches two tenants declares two connections,
as in the example below.

Anything else names no one tenant, and the connection is unaddressed:
no env row bound to it, more than one, a name no `tenantDispatch` row
binds, or one that several rows bind. `emit-compose` refuses a cluster with
one such connection, with the reason, where the parser and
`lint:bundle-isolation` accept it. The parser itself refuses two from one
bundle to one port, as it does the example below with both tenant rows'
binding set to `T_ALICE`:

```
cluster.toml: connections "notes-alice" and "notes-bob" (from "cloister-router") both reach "notes.http" in env "compose", and neither names one tenant. "notes" runs as one instance per tenant, and connection "notes-bob" names no one tenant: no tenantDispatch row names its env row "T_BOB" as a binding
```

The parser refuses two `tenantDispatch` rows that name one tenant of
the bundle: the tenant's container is one, and carries one row's `mode`
and `matchValue` ("name each tenant once").

An instance that serves a port on a number is reached at its own name:
alice's `notes` is `notes-alice:8080`, on a network that it and its caller
alone are on (ADR-0075 §20). The name is a host's, so the bundle's and the
tenant's together are a DNS label: lower-case letters, digits and hyphens, 63
at most. One that is not leaves the connection unaddressed, and `emit-compose`
refuses it with the reason. An instance dials on networks of its own too, so no
network joins two tenants' instances.

An instance that serves a unix socket is reached at the socket, in the
directory it alone binds in. A program that leaves its socket's file when it
ends, and will not start over one, cannot be started again there: workerd is
one. A port on a number has no such file.

### Operator opt-in shape (Phase 1 + 2 lint)

`notes` here is a server that serves HTTP on port 8080:

```toml
[[bundles]]
name = "cloister-router"
# ... (the dispatcher)

  [[bundles.external.env]]
  name = "T_ALICE"
  connection = "notes-alice"

  [[bundles.external.env]]
  name = "T_BOB"
  connection = "notes-bob"

[[bundles]]
name = "notes"
description = "Per-tenant notes (perTenant=true)"
tier = "cluster"
kind = "external"
perTenant = true                     # cedcf3 Phase 1

  [bundles.external]
  image = "registry.example/notes@sha256:<digest>"
  httpPort = 8080

  [[bundles.ports]]
  name = "http"
  port = 8080
  appProtocol = "art.http"
  expose = "cluster"

[[connections]]                      # one connection per tenant (ADR-0075 §12)
from = "cloister-router"
name = "notes-alice"
appProtocol = "art.http"

  [[connections.targets]]
  env = "compose"
  bundle = "notes"
  port = "http"

[[connections]]
from = "cloister-router"
name = "notes-bob"
appProtocol = "art.http"

  [[connections.targets]]
  env = "compose"
  bundle = "notes"
  port = "http"

[[routes]]
kind = "tenantDispatch"
path = "/"
  [[routes.tenantDispatch.tenants]]
  name = "alice"
  mode = "sni"
  matchValue = "alice.cluster.example"
  binding = "T_ALICE"                 # binding-correlation chain — Inv 9
  [[routes.tenantDispatch.tenants]]
  name = "bob"
  mode = "path-prefix"
  matchValue = "/t/bob"
  binding = "T_BOB"
```

`task lint` walks all three checks, and emit-compose emits
`notes-alice` and `notes-bob`. The router's `T_ALICE` and `T_BOB` are
`notes-alice:8080` and `notes-bob:8080`.

A server that serves a unix socket declares `ipcSocket`, and `socket` in place
of `port` on its port row, both `/run/cloister-uds/notes/notes.sock` say. Each
instance binds `/run/cloister-uds/notes/<tenant>/notes.sock`, handed to it as
`TENANT_SOCKET`, and the router's bindings hold alice's and bob's paths.

## Cross-references

- [ADR-0030](../adr/0030-multi-workerd-tenant-isolation.md) — multi-workerd substrate (the §A1/A5 tenancy primitives)
- [ADR-0034](../adr/0034-multi-tenant-access-spec.md) — true multi-tenant access spec
- [ADR-0026](../adr/0026-tool-composition-model.md) — `[inputs.*]` tool composition (where per-input tenancy lives)
- [`docs/security/threat-model.md`](../security/threat-model.md) §13.7 — per-tenant security properties enforced by this model
- [`docs/reference/bundle-topology.md`](bundle-topology.md) — the bundle classification this composes with
- [`recipes/multi-tenant-smoke/`](../../recipes/multi-tenant-smoke/) — minimal multi-tenant recipe demonstrating `tenantDispatch`
- `lint/bundle-isolation.mjs` — the lint that holds these invariants
- Tracking beads: `cloister-ce936e` (this doc and Inv 7), `cloister-cedcf3` (`perTenant`, whose phases are listed [above](#status)), `cloister-cbfd7f` (ADR-0034)
