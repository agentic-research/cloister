# Recipe: `multi-tenant-smoke`

The smallest cluster that demonstrates ADR-0030 §A2 multi-tenant
dispatch — SNI + path-prefix routing through cloister-router to per-
tenant workerds, with byte-equivalent 404 across every "did not
dispatch" path per threat-model §13.7.1 / §13.7.6.

## Operator surface

Edit `cluster.toml` — the operator-readable declaration of bundles,
connections, storage, and routes. Three files are generated from it and
ship in the scaffold: the gateway's directory, `gateway/` (its
declaration, `gateway.json`, and the workerd config its image serves,
`config.capnp`), and `cluster.compose.yaml`. After each edit, run
`cloister cluster generate` to rewrite them. It checks the declaration
with the reader the gateway uses, and leaves the files alone if a check
fails. `cloister cluster up` refuses a `cluster.compose.yaml` that
`cluster.toml` no longer renders. The gateway runs what `gateway/`
declares: `cluster.compose.yaml` gives the directory to `cloister-router`,
read-only, at `/etc/cloister`, where the image's command serves
`config.capnp` ([ADR-0090](https://github.com/agentic-research/cloister/blob/main/docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)). `cloister cluster generate` renders the config
from the template in the cloister checkout it runs from, and the gateway
refuses to start on an image built from another template.

## What's included

| Bundle           | Tier        | Why it's here                              |
| ---------------- | ----------- | ------------------------------------------ |
| `cloister-router` | hypervisor  | Multi-tenant dispatcher (no `/mcp` route)  |
| `alice-tenant`   | cluster     | Receives SNI-matched requests (`alice.cluster.example`) |
| `bob-tenant`     | cluster     | Receives path-prefix-matched requests (`/t/bob`)        |

Routes advertised by `cloister-router`:

- `/health` — the router's own liveness probe, asked by one of its names, as
  `localhost`. By a tenant's host it is the tenant's.
- `/` — `tenantDispatch` catch-all that routes by SNI (Map lookup,
  O(1)) or path-prefix (full-walk no-early-break, constant-time WRT
  row position per `cloister-92e846`).

The router does NOT serve `/mcp` directly — every tenant workerd
serves its own routes (this is the substrate-as-shell pattern; ADR-0030
§A1 isolates each tenant in its own workerd process).

## What this demonstrates

- **Cross-tenant 404 byte-equivalence** (`cloister-92e846` / §13.7.1):
  `curl --resolve no.such.tenant.example:8787:127.0.0.1
  http://no.such.tenant.example:8787/` returns the SAME 256-byte
  constant-time 404 as the same request for `alice.cluster.example` when
  alice isn't wired, at every path, so the answer doesn't say which tenants
  are declared.
- **Path-prefix routing** (§13.7.6(b)): `curl http://localhost:8787/t/bob/foo`
  is dispatched to bob's workerd with `/foo` (prefix stripped).
- **SNI routing**: `curl --resolve alice.cluster.example:8787:127.0.0.1
  http://alice.cluster.example:8787/anything` reaches alice's workerd with
  its path and query as sent. The router listens for plain HTTP on 8787
  and matches the name the request's URL carries, so this is the request
  a local run answers; a proxy that terminates TLS in front of it sends
  the same name on.
- **What a tenant reads as its host**: in both modes the router addresses
  the request to the authority it dials the tenant at, so a tenant reads
  that as `Host`, not the name the client called
  ([ADR-0075](https://github.com/agentic-research/cloister/blob/main/docs/adr/0075-one-graph.md) §18). Here that is the
  tenant's service and port, `alice-tenant:8080`.
- **A tenant that gives no answer** (ADR-0002, amended 2026-12-25): the
  router answers its requests 502, and logs the binding each went through.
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
cloister cluster generate   # rewrites gateway/ and cluster.compose.yaml from cluster.toml
task up                     # runs cluster.compose.yaml (cloister cluster up --dir .)
```

The gateway's image is published nowhere: build it in the cloister checkout with
`task image:load`, which loads it as `cloister:0.1.0`, the name `cluster.toml`
gives it ([Ship it as a container](https://github.com/agentic-research/cloister/blob/main/GETTING-STARTED.md#9-ship-it-as-a-container)).
The gateway then starts, and serves the scaffold's `gateway/config.capnp` (see
"Operator surface"). It defines an external service for each tenant,
`cloister.T_ALICE` and `cloister.T_BOB`, and `cluster.compose.yaml` gives
each its address: the tenant's service, and the number its `http` port declares.

The tenants do not start. Their image is a placeholder: `alice-tenant` and
`bob-tenant` name the gateway image, which carries no tenant code. It
serves only the config a placement gives it at `/etc/cloister`, and a
placement gives one to the gateway's host alone (ADR-0090 §1, §4), so each
tenant stops at start, and a request the gateway routes to one fails at
its dial. Swap in real tenant images to see a request dispatched.

## Related: `perTenant = true`

This recipe demonstrates the **routing primitive** — explicit per-tenant
bundles (`alice-tenant`, `bob-tenant`) hand-declared by the operator
with the `tenantDispatch` route fanning external traffic out to them.

One bundle can stand for every tenant instead. With `perTenant = true` the
compose file runs it as one service for each tenant a `tenantDispatch` route
sends to it. See [`docs/reference/tenancy-model.md`](https://github.com/agentic-research/cloister/blob/main/docs/reference/tenancy-model.md)
for the operator model + worked example. Lint Invariants 8 + 9
(`lint/bundle-isolation.mjs`) enforce the chain at
`task lint` time:

| Inv | What it catches |
|---|---|
| 7 | tenantDispatch row.binding reaches a bundle that an input runs in (`tenancy.host`): the one of the row's name, or one that is `perTenant` |
| 8 | `perTenant = true` bundle MUST have a `tenantDispatch` route declared |
| 9 | perTenant bundle MUST be wired by at least one tenantDispatch row's binding |

## Cross-references

- [ADR-0030](https://github.com/agentic-research/cloister/blob/main/docs/adr/0030-multi-workerd-tenant-isolation.md) — multi-workerd tenant isolation
- [ADR-0031](https://github.com/agentic-research/cloister/blob/main/docs/adr/0031-cloister-capnp-as-build-artifact.md) — `cloister.capnp` as build artifact
- [ADR-0034](https://github.com/agentic-research/cloister/blob/main/docs/adr/0034-multi-tenant-access-spec.md) — true multi-tenant access spec
- [ADR-0090](https://github.com/agentic-research/cloister/blob/main/docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md) — the gateway runs what its cluster directory declares
- [`docs/reference/tenancy-model.md`](https://github.com/agentic-research/cloister/blob/main/docs/reference/tenancy-model.md) — operator model for `perTenant` + Inv 7/8/9
- [`docs/security/threat-model.md`](https://github.com/agentic-research/cloister/blob/main/docs/security/threat-model.md) §13.7 + §13.8 — per-tenant security properties
- [`docs/reference/backend-kinds.md`](https://github.com/agentic-research/cloister/blob/main/docs/reference/backend-kinds.md) — wire formats per backend
- [`docs/reference/bundle-topology.md`](https://github.com/agentic-research/cloister/blob/main/docs/reference/bundle-topology.md) — hypervisor vs cluster tier
- Tracking beads: `cloister-0f144c` (router-table tests), `cloister-92e846` (cycle parent — adversarial 2026-06-22), `cloister-9339c0` (unwired-binding warn redaction), `cloister-cedcf3` (perTenant + Inv 8 + Inv 9)
