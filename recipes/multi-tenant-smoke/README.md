# Recipe: `multi-tenant-smoke`

The smallest cluster that demonstrates ADR-0030 §A2 multi-tenant
dispatch — SNI + path-prefix routing through cloister-router to per-
tenant workerds, with byte-equivalent 404 across every "did not
dispatch" path per threat-model §13.7.1 / §13.7.6.

## Operator surface

Edit `cluster.toml` — the operator-readable declaration of bundles,
connections, storage, and routes. Two files are generated from it and
ship in the scaffold: `gateway/gateway.json`, the gateway's declaration,
and `cluster.compose.yaml`. After each edit, run
`cloister cluster generate` to rewrite them. It checks the declaration
with the reader the gateway uses, and leaves the files alone if a check
fails. `cloister cluster up` refuses a `cluster.compose.yaml` that
`cluster.toml` no longer renders. The gateway image does not read a
scaffold's `gateway/gateway.json` yet: it runs cloister's own
declaration, which it was built with
([ADR-0090](../../docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)).

## What's included

| Bundle           | Tier        | Why it's here                              |
| ---------------- | ----------- | ------------------------------------------ |
| `cloister-router` | hypervisor  | Multi-tenant dispatcher (no `/mcp` route)  |
| `alice-tenant`   | cluster     | Receives SNI-matched requests (`alice.cluster.example`) |
| `bob-tenant`     | cluster     | Receives path-prefix-matched requests (`/t/bob`)        |

Routes advertised by `cloister-router`:

- `/health` — substrate liveness probe.
- `/` — `tenantDispatch` catch-all that routes by SNI (Map lookup,
  O(1)) or path-prefix (full-walk no-early-break, constant-time WRT
  row position per `cloister-92e846`).

The router does NOT serve `/mcp` directly — every tenant workerd
serves its own routes (this is the substrate-as-shell pattern; ADR-0030
§A1 isolates each tenant in its own workerd process).

## What this demonstrates

- **Cross-tenant 404 byte-equivalence** (`cloister-92e846` / §13.7.1):
  `curl https://no.such.tenant.example/` returns the SAME 256-byte
  constant-time 404 as `curl https://alice.cluster.example/` when alice
  isn't wired. No tenant-existence oracle.
- **Path-prefix routing** (§13.7.6(b)): `curl https://router/t/bob/foo`
  is dispatched to bob's workerd with `/foo` (prefix stripped).
- **SNI routing**: `curl --resolve alice.cluster.example:8787:127.0.0.1
  https://alice.cluster.example/anything` reaches alice's workerd
  unchanged.
- **Unwired-binding throttle** (`cloister-9339c0` / §13.7.6(d)):
  repeated probes against a tenant whose binding the operator declared
  but didn't wire emit AT MOST ONE structured log line per binding,
  regardless of probe volume. No log-channel enumeration vector.

## Scaffolding

```sh
cloister init --recipe multi-tenant-smoke --out my-cluster
cd my-cluster
# Edit `cluster.toml` to swap the placeholder tenant images for real
# tenant workerds. Then:
cloister cluster generate   # rewrites gateway/gateway.json and cluster.compose.yaml from cluster.toml
task up                     # runs cluster.compose.yaml (cloister cluster up --dir .)
```

A scaffold's gateway does not start yet. The image's config defines the
external services cloister's own declaration connects to (see "Operator
surface"), and workerd refuses the `--external-addr` that
`cluster.compose.yaml` gives `cloister-router` for each tenant:
`Config did not define any external service named "cloister.T_ALICE" to
match the override provided on the command line.` It starts once ADR-0090's
second slice is built: the image then carries code, and the gateway reads
the scaffold's `gateway/` directory (§1, §2, §4).

The tenants' image is a placeholder. `alice-tenant` and `bob-tenant` name
the gateway image, which carries no tenant code: each runs a copy of the
gateway, on port 8787, and nothing listens on the socket its `http` port
declares. With the second slice they stop at start, since the image then
serves only the config a placement gives, and a placement gives one to the
gateway's host alone (§1, §4).

## Related: `perTenant = true` (cloister-cedcf3 Phase 1)

This recipe demonstrates the **routing primitive** — explicit per-tenant
bundles (`alice-tenant`, `bob-tenant`) hand-declared by the operator
with the `tenantDispatch` route fanning external traffic out to them.

The **next-step abstraction** (`perTenant: Bool` on a single bundle,
shipped 2026-06-24) lets one bundle declare itself tenant-scoped and
emit-compose Phase 2 (deferred) will spawn the per-tenant containers
automatically. See [`docs/reference/tenancy-model.md`](../../docs/reference/tenancy-model.md)
for the operator model + worked example. Lint Invariants 8 + 9
(`lint/bundle-isolation.mjs`) enforce the chain at
`task lint` time:

| Inv | What it catches |
|---|---|
| 7 | tenantDispatch row.binding reaches a bundle of the row's name that an input runs in (`tenancy.host`) |
| 8 | `perTenant = true` bundle MUST have a `tenantDispatch` route declared |
| 9 | perTenant bundle MUST be wired by at least one tenantDispatch row's binding |

## Cross-references

- [ADR-0030](../../docs/adr/0030-multi-workerd-tenant-isolation.md) — multi-workerd tenant isolation
- [ADR-0031](../../docs/adr/0031-cloister-capnp-as-build-artifact.md) — `cloister.capnp` as build artifact
- [ADR-0034](../../docs/adr/0034-multi-tenant-access-spec.md) — true multi-tenant access spec
- [ADR-0090](../../docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md) — the gateway runs what its cluster directory declares
- [`docs/reference/tenancy-model.md`](../../docs/reference/tenancy-model.md) — operator model for `perTenant` + Inv 7/8/9
- [`docs/security/threat-model.md`](../../docs/security/threat-model.md) §13.7 + §13.8 — per-tenant security properties
- [`docs/reference/backend-kinds.md`](../../docs/reference/backend-kinds.md) — wire formats per backend
- [`docs/reference/bundle-topology.md`](../../docs/reference/bundle-topology.md) — hypervisor vs cluster tier
- Tracking beads: `cloister-0f144c` (router-table tests), `cloister-92e846` (cycle parent — adversarial 2026-06-22), `cloister-9339c0` (unwired-binding warn redaction), `cloister-cedcf3` (perTenant + Inv 8 + Inv 9)
