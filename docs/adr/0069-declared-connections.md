---
title: "ADR-0069: Declared connections — the service dials a name, the substrate decides what answers"
status: Accepted (2026-11-11)
date: 2026-10-20
tags: [connections, ports, env, app-protocol, credentials, vault, confinement, local-dev, gcp, llo-boundary]
threat_model: docs/security/threat-model.md
relates_to:
  - 0004-capnp-manifest.md
  - 0010-vault-and-bundle-clusters.md
  - 0030-multi-workerd-tenant-isolation.md
  - 0033-bd-substrate-binding.md
  - 0035-cloister-llo-boundary.md
  - 0051-uds-input-transport.md
  - 0066-what-a-notme-wimse-uri-names.md
  - 0068-confinement-is-a-lattice.md
---

# ADR-0069: Declared connections

Tracking bead: `cloister-77870d`. Related: `cloister-778a44` (edge `appProtocol` has no reader).

Prior beads this picks up:
- `cloister-6fc72e` shipped non-MCP *routes* (OCI registry, OIDC bridge), which proved ADR-0002's protocol-agnostic seam on the inbound side only.
- `cloister-0fa3d7` added the `art.*` / `x-<vendor>-*` lint, and `cloister-0402b5` made the label set substrate-controlled. This ADR is the first reader of that label.
- `cloister-9d19e3` / `cloister-c2bd47` (ADR-0033) are why bead access goes through rsry MCP and never a SQL connection (§3).
- `cloister-c9cf2d` (parked) covers minting SQL credentials, which would also apply to `art.mysql` / `art.postgres` targets.

## Context

The use case is ordinary: **a local dev environment that mirrors a GCP
deployment of Go containers.** In GCP a service talks to Cloud SQL, Pub/Sub,
GCS and its siblings; locally the same image should talk to a Postgres
container, the emulators and the local siblings — no code change, no
per-environment config inside the service. It is network wired to network,
the thing compose / Kubernetes Services / Istio already do.

Cloister has fragments of this and none of them connect:

| Today | Problem |
|---|---|
| `[[edges]].appProtocol` (ADR-0030 §A4) | validated by `lint-app-protocol`, read by nothing |
| `BundleSpec.httpPort` | one unnamed port, HTTP only |
| `confinement.port.bind` | the same port stated a second time; spec allows only one |
| `EnvVar { name, value }` | plaintext only — secrets become values |
| `Wire.binding` | a second, unchecked source of env var names |

## Boundary (ADR-0035)

This ADR is the **declaration half only**. Keeping the halves apart is the point.

- **Cloister owns:** the `cluster.toml` / `cluster.capnp` surface below, the
  per-environment resolution of targets, the derived env vars and confinement
  grants, and the rails that check them. All of it is emit-time data.
- **LLO owns:** whatever moves bytes — the broker that listens on the local
  endpoint, dials the target and injects the credential — and confinement
  enforcement, including widening confinement/v1 §4 to more than one port.
  Implementation choices there (e.g. building the broker on Pingora) are
  LLO's to make in LLO's ADRs, not here.
  Tracked as `ley-line-open-e2c5ce` (connection broker).

The seam between them is a data contract: cloister emits, per bundle, a list of
`{endpoint, target, appProtocol, credentialRef}` plus the confinement manifest.
Its shape is to be agreed with LLO before this ADR is accepted
(discovery-first: read LLO's current ADRs on the broker / host-runtime first).

**Agreed (2026-11-11).** The contract is two LLO documents, and cloister emits
both:
- **Within one placement (microVM):** confinement/v1 §6 unix-socket grants with
  `guestPort`, one per exposed port and one per connection. The issuer chooses
  the port and the digest commits to it (`ley-line-open-be3711`).
- **Across placements:** connections/v1, carried in the signed run grant
  (`connectionsDigest`, `connectionsDocument`), with canonical vectors on
  `ley-line-open-e9d940` (ADR-0046 Slice 1, LLO design PR #572). Cloister's
  emitter is `cloister-55424e`.

Cloister allocates every endpoint; LLO validates and refuses by name.
`credentialRef` is not in Slice 1. Brokered credentials are a later LLO
slice, and until then the `vaultSlice` env source is the only credential
path.

## Decision

### 1. The service surface, in one place

```toml
[bundles.orders]
image = "ghcr.io/acme/orders@sha256:…"

[[bundles.orders.ports]]                 # inbound
name        = "grpc"
port        = 8080
appProtocol = "art.grpc"
expose      = "cluster"                  # "none" | "cluster" | "edge"

[[bundles.orders.ports]]
name        = "metrics"
port        = 9090
appProtocol = "art.http"
expose      = "none"

[bundles.orders.env]                     # config — one source per name
LOG_LEVEL     = { value = "debug" }
STRIPE_KEY    = { vaultSlice = "orders-stripe" }
DATABASE_ADDR = { connection = "orders-db" }
PAYMENTS_ADDR = { connection = "payments" }

[bundles.orders.health]
port = "metrics"
path = "/healthz"

[[connections]]                          # outbound
from        = "orders"
name        = "orders-db"
appProtocol = "art.postgres"
[[connections.targets]]
env    = "local"
bundle = "postgres"
port   = "pg"
[[connections.targets]]
env        = "gcp"
cloudSql   = "proj:us-central1:orders"
vaultSlice = "orders-db-iam"

[[connections]]
from        = "orders"
name        = "payments"
appProtocol = "art.grpc"
[[connections.targets]]
env    = "local"
bundle = "payments"
port   = "grpc"
[[connections.targets]]
env      = "gcp"
cloudRun = "payments"
```

The service reads `DATABASE_ADDR` and dials it. That is its whole contract.

**Amended 2026-11-10 (`cloister-991e65`):** targets are a list of rows keyed by
`env`, not `[connections.target.<env>]` tables, because capnp has no map type.
In the shipped `cluster.toml` bundles are `[[bundles]]` rows, so ports are
`[[bundles.ports]]` inside one. The first slice declares only the `bundle`
target kind; `cloudSql` / `cloudRun` arrive as appended fields.
*(They have: `cloudSql` on 2027-01-01 and `cloudRun` on 2027-01-02, below.)*

#### Amendment (2026-12-08): a target may be a Kubernetes Service cloister does not place

A target was a bundle and its port. A workload in a cluster also dials
Services that are no bundle: one another team runs, a collector, a database an
operator applies by hand. `cluster.toml` could not say so, so `cluster k8s`
could not tell such an address from a typo, and let both pass as a note
([ADR-0070](0070-placements-and-channel-strength.md) §2, the amendment on note
kinds). A target row may now name the Service instead:

```toml
[[connections]]
from        = "orders"
name        = "ledger"
appProtocol = "art.http"
[[connections.targets]]
env = "local"
[connections.targets.kubernetesService]
name      = "ledger"
namespace = "ops"
port      = 8080
```

1. **A row names exactly one of `bundle` with `port`, and
   `kubernetesService`.** The name and namespace are DNS labels, and the port
   is a number from 1 to 65535: a Service another team runs has a number, and
   no port row of cloister's names it. Kubernetes holds a Service's name to
   the stricter DNS-1035 rule unless the cluster relaxes it to DNS-1123
   (KEP-5311), and the Service here is one cloister reads and never writes, so
   the parser takes the wider rule.
2. **Only a bundle placed `kubernetes` or `knative` in that env may name
   one.** The address is a cluster DNS name, which only a pod of that cluster
   resolves. A Worker its host runs, and a bundle placed anywhere else, is
   refused by name.
3. **The namespace is not one cloister places a `kubernetes` bundle in.**
   That namespace holds the bundle's one Service, and a second there would be
   one the run does not know (ADR-0070 §2). *(Since 2026-12-31 it holds each
   Service of the bundle's manifest, and one that is in no manifest is still one
   the run does not know: ADR-0070 §2.)* The parser refuses it. A Knative
   Service states its namespace in its manifest, which the parser does not
   read, so `cluster k8s` refuses a target in a `knative` bundle's own
   namespace.
4. **The edge's strength is `none`.** Cloister writes a NetworkPolicy only in
   a namespace it places a bundle in. Who else reaches the Service is up to
   policies `cluster.toml` does not state, and a `minStrength` above
   `none` fails the build (ADR-0070 §3).
5. **What reads it.** `cluster lower` writes the variable as
   `<scheme>://<name>.<namespace>.svc.cluster.local[:<port>]`, leaving out a
   port the scheme implies. `cluster k8s` holds a manifest's addresses to it
   (ADR-0070 §2, amendment of this date). `cluster graph` shows the edge with
   the role `unplaced` and names the Service, and `--json` gives it as
   `service`, with `to` empty. Compose lowers nothing for it: no bundle it
   places may name one. `inspect` reads a value as the Service by its full
   cluster DNS name only, ending `.svc` or `.svc.cluster.local`. A short
   name may reach it through the pod's DNS search path, which a plan does not
   state. *Amended 2027-01-01:* or by the longer of the two with the root's
   dot at its end, after which a lookup adds nothing to a name. With that dot
   the shorter is no Service's name: a pod on Kubernetes 1.37.0 found the
   Service by the longer, and nothing by the shorter.

Each of these follows prior art that names a Service the platform does not
run by what the cluster already calls it. Cilium's egress rule `toServices`
names one by `serviceName` and `namespace`
([Cilium Layer 3 policies](https://docs.cilium.io/en/stable/security/policy/layer3/),
[Cilium policy language](https://cilium.readthedocs.io/en/latest/security/policy/language/)).
Istio's ServiceEntry adds a service its registry does not hold, with hosts,
ports and `location: MESH_INTERNAL` for one inside the mesh
([Istio Service Entry](https://istio.io/docs/reference/config/networking/service-entry/)).
Radius declares a connection from a container by
`[scheme]://[serviceName]:[port]`, and a resource it does not deploy is
declared by hand with its host and port
([Radius container schema](https://docs.radapp.io/reference/resource-schema/core-schema/container-schema/),
[Radius portable resources](https://docs.radapp.io/guides/author-apps/portable-resources/howto-author-portable-resources)).
As in Radius, the declaration sits on the connection, so the edge carries the
name the caller reads.

The kind smoke holds this on a real cluster (`dev/lowered-kind.sh`). The
operator applies a Service in a namespace nothing of cloister's is in, and
`caller` reaches it at the address `cluster lower` wrote. A pod with no
declared connection reaches it too, as `cluster graph` says the edge is
`none`.

#### Amendment (2027-01-01): a target may be a database that Cloud SQL runs

The system of this section's example has its database in a container on a local
cluster, and in Cloud SQL in Google Cloud. The container is a bundle. The
instance had no word in `cluster.toml`, so such a system could not be declared
as it runs, and `inspect` called its program's dial to the instance undeclared
with nothing to declare it by. The `cloudSql` target is built:

```toml
[[connections]]
from        = "orders"
name        = "orders-db"
appProtocol = "art.postgres"
[[connections.targets]]
env    = "local"
bundle = "postgres"
port   = "sql"
[[connections.targets]]
env = "prod"
[connections.targets.cloudSql]
instance = "example-project:us-central1:orders"
port     = 5432
```

A row for each environment says what answers there, and nothing else of the
bundle differs for it: its texts name the connection, as
`${CLOISTER_CONNECTION_HOST_orders-db}`
([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §5).

1. **A row names exactly one of a bundle's port, a `kubernetesService` and a
   `cloudSql`.** An instance is named by its connection name, the "Connection
   name of the Cloud SQL instance used in connection strings" ([Cloud SQL's
   API](https://docs.cloud.google.com/sql/docs/postgres/admin-api/rest/v1/instances)):
   its project, its region and its ID, with a colon between each two. It is a
   table and not the one text of the example above, since a program is given a
   port too, and an instance has no port row that names one.
2. **Only a bundle placed `cloudRun` in that env may name one.** How its program
   reaches the instance is in its Terraform: at an address, or by a socket that
   Cloud Run puts in its container. *(Amended 2027-01-01:* what `cluster lower`
   writes dials an address, which the instance's operator gives:
   [ADR-0070](0070-placements-and-channel-strength.md) §2.*)* Cloister gives a
   bundle placed anywhere else each address it dials, and a connection name is
   not one.
3. **The connection speaks a database's wire.** `art.postgres` joins the labels
   beside `art.mysql` ([ADR-0030](0030-multi-workerd-tenant-isolation.md) §A4),
   and a connection to SQL Server has a vendor's. What an instance runs is not
   declared. The inputs say it, and `inspect` holds it to the wire (§3).
4. **The edge's strength is `none`, and its role `unplaced`**, as for a Service
   cloister does not place. Who else reaches the instance is up to settings in
   Google Cloud that `cluster.toml` does not state.
5. **What reads it.** `cluster graph` names the instance, and `--json` gives it
   as `cloudSql`, with `to` empty. Compose and `cluster k8s` write nothing for
   it: no bundle they place may name one. `cluster lower` writes its address
   into its program's Terraform (since 2027-01-01). `inspect` finds it in what a
   program is given: an address that the inputs give the instance, the directory
   of its socket (`/cloudsql/<connection name>`), its connection name, where the
   inputs or `cluster.toml` have that name, or the list of the instances whose
   sockets Cloud Run puts in the program's container. A plan's reference to the
   instance is one too, since the value may be known only after apply. The
   instance may be one that the configuration makes, or one that it looks up
   ([ADR-0073](0073-resource-facts-are-imported-never-granted.md)).
6. **An instance is known by its project and its ID.** The ID is "used to
   uniquely identify your instance within the project" ([instance
   settings](https://docs.cloud.google.com/sql/docs/postgres/instance-settings)),
   so its region is compared where the inputs give one. A plan that makes an
   instance gives its project and what it runs, and neither its connection name
   nor an address. It gives the ID unless that is computed, and the region only
   where the configuration states one (OpenTofu 1.10.7 with version 6.50.0 of
   Google's provider). A dial to an instance whose ID is not known may be the
   declared one, and the report says that it may.
7. **What is no workload is no bundle.** A plan names databases and queues too,
   and a dial to one that has a bundle's name counted as a dial to the bundle.
   It is a dial to what it names now, and is declared by a target that names
   that. Where no target can yet, for a queue, or for a database that a bundle
   placed elsewhere dials, the finding says so.
8. **A draft writes it** where the inputs give the whole of the instance's name
   and what it runs: a connection named after its ID, at the port Google's
   guides give
   ([PostgreSQL](https://docs.cloud.google.com/sql/docs/postgres/connect-run),
   [MySQL](https://docs.cloud.google.com/sql/docs/mysql/connect-run)), and that
   connection's token where a text has the instance's address. Else a note says
   why not, and what to write.

Cloud Run's own API has this edge the same way round. It is the caller's, and it
names each instance by its connection name: in its first version an annotation
of the revision "sets Cloud SQL connections"
([RevisionTemplate](https://docs.cloud.google.com/run/docs/reference/rest/v1/RevisionTemplate)),
and in its second a volume has "A list of Cloud SQL instance connection names"
([Volume](https://docs.cloud.google.com/run/docs/reference/rest/v2/Volume)).

Not here: the same target for a bundle placed `kubernetes` or `knative`, which
cloister would have to give an address, and which needs `outside = "any"`
([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §10);
a `cloudRun` target, a service cloister does not place *(built on 2027-01-02:
below)*; and §3's `database` and `branch`.

Two plans that OpenTofu rendered of one configuration hold the reading
(`test/fixtures/terraform/google-database.tf`): the first one, before its
databases are made, and one after. A plan and a state of another do so for
databases that it looks up
(`test/fixtures/terraform/google-looked-up-databases/main.tf`).

#### Amendment (2027-01-02): a target may be a service on Cloud Run that cloister does not place

This section's example calls `payments`, a bundle on a local cluster and a
service on Cloud Run in Google Cloud. Where another team's Terraform makes that
service, it is no bundle, and the call had no word in `cluster.toml`. So
`inspect` listed the call and did not judge it, and a draft kept the service's
address in the program's settings. Lowered for a local cluster, the program was
given the address of production. The `cloudRun` target is built:

```toml
[[connections]]
from        = "orders"
name        = "rates"
appProtocol = "art.http"
[[connections.targets]]
env    = "local"
bundle = "rates-stand-in"
port   = "http"
[[connections.targets]]
env = "prod"
[connections.targets.cloudRun]
name    = "rates"
region  = "us-central1"
project = "other-project"
```

1. **A row names exactly one of a bundle's port, a `kubernetesService`, a
   `cloudSql` and a `cloudRun`.** A service is named by the three parts of
   Google's own name for it,
   `projects/{project}/locations/{location}/services/{serviceId}`
   ([services](https://docs.cloud.google.com/run/docs/reference/rest/v2/projects.locations.services)),
   and Google's Terraform provider takes the same three where a configuration
   looks one up. Each is required: two services may have one name, in two
   regions or two projects. So it is a table, and not the one text of the
   example above.
2. **The project goes by its ID or its number.** Google's API takes either:
   "{project} can be project id or number"
   ([services.create](https://docs.cloud.google.com/run/docs/reference/rest/v2/projects.locations.services/create)).
   An address that says which service it is of has the number alone, and a
   caller may have been given no more than that.
3. **It has no port.** Cloud Run answers at 443, whatever the service's
   container listens on.
4. **Only a bundle placed `cloudRun` in that env may name one**, as of a
   database that Cloud SQL runs. How its program is given the address is in its
   Terraform.
5. **The connection speaks HTTP**: `art.http`, `art.http2`, `art.grpc` or
   `art.mcp-jsonrpc`. Any other label is refused, a vendor's too. Which of the
   four the service speaks is not read, so nothing holds the connection to it.
6. **The edge's strength is `none`, and its role `unplaced`**, as for a Service
   of the cluster's and for a database. Who else may call the service is up to
   its own settings in Google Cloud.
7. **What reads it.** `cluster graph` names the service, and `--json` gives it
   as `cloudRun`, with `to` empty. Compose and `cluster k8s` write nothing for
   it: no bundle they place may name one. `inspect` holds a plan and a state to
   it ([ADR-0074](0074-the-graph-is-derived-cluster-toml-holds-intent.md) §4,
   amendment of this date). `cluster lower` writes the address that Google says
   it gives the service into the caller's Terraform
   ([ADR-0070](0070-placements-and-channel-strength.md) §2, amendment of this
   date).
8. **A draft writes it** where the inputs give the service's name, its region
   and its project, whether by an address of it or by a lookup: a connection of
   the service's name, and that connection's token where a text has the address.
   It is drafted `art.http`, and a note says that this is assumed. Where the
   inputs give less, a note says what is missing, and what to write.

Not here: the same target for a bundle placed `kubernetes` or `knative`.
Cloister would have to give it the address, and the bundle needs
`outside = "any"`
([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §10).

A plan and a state that OpenTofu rendered of one configuration hold the reading
(`test/fixtures/terraform/google-looked-up-services/main.tf`).

### 2. Rules

- **`expose` says who may reach a port, and nothing else.** Three values
  (`""` reads as `"none"`):
  - `none`: no channel. The port is documentation (and a health-check name);
    nothing reaches it, and no connection may target it.
  - `cluster`: reachable only through declared connections. On `microvm` it is
    a §6 bind socket that only a connecting bundle's grant names; on
    `kubernetes`, NetworkPolicies admit only declared sources.
  - `edge`: everything `cluster` is, AND reachable from outside the cluster's
    declared edges. On a developer machine (`microvm`, `cloister cluster
    up`), that is the host: TCP on `127.0.0.1:<port>`, loopback only, never
    `0.0.0.0`, relayed to the bundle's bind socket for as long as `up` runs.
    Anything on the host can reach it, which is the point, and `up` prints
    each one. Placements that do not lower `edge` yet refuse it by name
    (`kubernetes`: a NodePort plus kind `extraPortMappings`, with the broker
    work, `cloister-55424e`). *(`kubernetes` takes it since 2026-12-30: the
    amendment of that date, below.)*

  `expose` never chooses an address or a port number: the number is the
  port row's, on every placement.
- **Names across references, numbers only on the port row.** Connections and
  health checks name a port.
- **One env namespace, one source per name.** Literal, vault slice,
  connection, emulator convention, platform convention — two sources for one
  name fails the build (compose's last-writer-wins is the bug this prevents).
- **Targets are per environment; the image is not.** The `targets` row whose
  `env` matches is selected at emit (`--env local|gcp`); every connection must resolve for every
  env the cluster declares.
- **Platform conventions are emitted, not hand-set.** `PORT` (Cloud Run) from
  the first exposed port; `PUBSUB_EMULATOR_HOST` / `STORAGE_EMULATOR_HOST` /
  `FIRESTORE_EMULATOR_HOST` / `SPANNER_EMULATOR_HOST` when a `local` target is
  an emulator. Google's client libraries already honour these, so GCP APIs need
  no broker locally.
- **Endpoint addresses are allocated, not typed.** The address behind a
  `connection` env var is assigned by the emitter, deterministically.
- **Credentials are references.** `vaultSlice` everywhere, never a value
  (ADR-0010 / ADR-0051). A brokered connection's credential is injected by the
  broker, so the service never holds it; `vaultSlice` *env* is the fallback for
  what cannot be brokered. The `gcp` target authenticates via Workload Identity
  Federation from the bundle's notme identity (ADR-0066), never a key file.
- **`appProtocol` is consumed.** It is carried into the LLO contract (what the
  broker does with it is LLO's) and checked: a connection's `appProtocol` must
  equal its target port's. Edge `appProtocol` becomes derived from these.
  New blessed labels this needs: `art.postgres`, `art.mysql`, `art.redis`
  (ADR-0030 §A4 amendment).

#### Amendment (2026-11-19): compose reads `expose` too

`emit-compose` was the one emitter that did not read `expose`. It published
every bundle's `httpPort` on the host, whether or not anything said the port
should be reachable from outside. It now follows the rule above:

- A port declared `edge` is published on the host at `127.0.0.1:<port>`,
  loopback only, as `cluster up` does.
- Any other port is not published. That includes `httpPort` on its own,
  which is where a wire reaches the bundle and says nothing about the host.
  The compose file carries a comment on each such service naming the port and
  the row that would publish it, so the absence is stated where it is read.
  *(Since 2026-12-29 `httpPort` is retired, [ADR-0075](0075-one-graph.md) §22,
  and the comment names each TCP port the file does not publish.)*

For that to be expressible, a port may be declared on a bundle placed
`compose`. It was refused on a `process` bundle with no placement, on the
ground that nothing lowered it. Such a bundle is placed `compose`
(ADR-0070 §2, amendment of the same date), and compose lowers its ports as
above. Two things are unchanged:

- A **connection** between two compose bundles is lowered for env
  `compose`, and refused by name for any other env (ADR-0075 §7).
- `runtime plan` still refuses to lower a port for a bundle that is not
  `microvm`: it has no way to hand such a bundle a channel.

This amendment first said compose was not a placement kind, because the
emitter ran every bundle whatever its placement. That described the emitter,
not a principle, and it was the inconsistency to remove: ADR-0070's amendment
makes compose a placement and the emitter follow it.

Two cases are refused or stated, not guessed: an `edge` port on the one
bundle that runs inside the gateway's network namespace is refused, naming
the gateway as where to declare it (*no bundle runs there since 2026-12-27,
ADR-0091 §4*); and an `edge` port on a `perTenant`
bundle is not published, with a comment saying one host port cannot serve
every tenant's instance.

**What an existing cluster sees.** A port it relied on from the host is no
longer there until a `[[bundles.ports]]` row declares it `edge`. In this
repository the gateway's 8787 is declared, in `cluster.toml` and in every
recipe; the identity service's 8788 is not, and is no longer published.

#### Amendment (2026-12-09): the host port is the placement's

An `edge` port was published on the host at its own number, always. Two
things broke on that.

- `cloister init --port N` scaffolds a cluster whose gateway is reached on
  another host port, so that two scaffolds, or a scaffold and this
  repository, can run side by side (*each has had a cluster name of its own since
  2026-12-30,
  [ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §7*).
  It did that by rewriting the host half of
  the compose file's `ports:` line. `cluster up` refuses a compose file its
  `cluster.toml` no longer renders (ADR-0087), so a scaffold made with
  `--port` on any number but the recipe's own was refused before anything
  started.
- Two bundles whose `edge` ports share a number cannot both be published on
  one host: the host binds the port for one container, and the other fails to
  start. The compose emitter did not say so. Only `cluster up`'s relay refused
  it, and only for microVM bundles.

The host port is now declared with the placement. A `compose` or `microvm`
placement's `[[bundles.placements.ports]]` row may set `hostPort`: the port on
the host, at `127.0.0.1`, that an `edge` port is published on. The workload
still listens on the port row's number, and every peer in the placement still
dials it there. Only the number on the host moves. 0, or no row, means the
port's own number, so every existing file means what it meant.

```toml
[[bundles.ports]]
name = "http"
port = 8787
expose = "edge"

[[bundles.placements]]
env = "compose"
kind = "compose"

[[bundles.placements.ports]]
name = "http"
hostPort = 9000          # published as 127.0.0.1:9000, listened on at 8787
```

- `hostPort` is the one field a constructed placement's ports row sets. A
  row's `port` and `expose` are for forwarded kinds (ADR-0074 §7), where
  something sits in front of the workload. On `compose` and `microvm` nothing
  does, so they are refused there. A forwarded kind publishes nothing on a
  host port, so it takes no `hostPort`.
- Only an `edge` port is published, so a `hostPort` for any other port is
  refused: it would say nothing.
- One host port publishes one bundle port. Two on one host port in one
  environment are refused by name when `cluster.toml` is parsed, whichever
  placement publishes each. The check runs for every environment
  `cluster.toml` names and for the compose environment.
- One function gives every port's host port (`portsFor`, through
  `publishedPorts`). The compose emitter, `cluster up`'s edge relay and
  `init` read it there.
- `init --port N` declares it, as the `hostPort` in the compose placement row
  of the bundle whose port it is. The scaffold's compose file and gateway
  declaration are rendered from its `cluster.toml`, so the scaffold is what
  `cluster up` checks. A recipe publishes one port on the host, and that is
  the port `--port` moves. A recipe that published none, or several, is
  refused, because which port to move would be a guess.
- `init --port` writes no placement row. A bundle with no rows runs in every
  environment, and a row narrows it to the environments its rows name, which
  only the recipe can say. So every recipe's gateway declares its compose
  placement row, and a recipe whose port's bundle declares none is refused by
  name.

The rule above that `expose` never chooses an address or a port number still
holds: `expose` says only who may reach a port. The number a workload listens
on is the port row's on every placement. The number on the host is now the
placement's.

#### Amendment (2026-12-30): on Kubernetes, the manifest says which callers

`edge` on a bundle placed `kubernetes` was refused by name, until cloister could
write a NodePort for it. But what opens a port on a cluster is a choice the
declaration does not hold, and is made in objects of the operator's: an Ingress
or an HTTPRoute, a Service of type `LoadBalancer`, a policy that admits a
metrics scraper's pods. So cloister opens nothing itself. `cluster.toml` says
that callers other than the declared ones reach the port, and the bundle's
manifest says which:

- `cluster k8s` reads the manifest's NetworkPolicies and its Service, and
  refuses one that opens any other port;
- `cluster lower` writes a first policy in the manifest, which admits every
  source to the port, for the operator to narrow;
- `kind.conf` publishes the node port the Service states for it on the host's
  loopback, at `127.0.0.1`, as on the other placements of a developer's machine.

Every connection into the port has strength `none`
([ADR-0070](0070-placements-and-channel-strength.md) §3, amendment of the same
date). A port that is `edge` in one environment alone says so in that
environment's placement row (`[[bundles.placements.ports]]`).

### 3. Databases: the protocol is the wire, the engine is the target

MySQL, Postgres and Dolt look like three choices and are really two wires:

| `appProtocol` (wire) | Engines that speak it |
|---|---|
| `art.mysql` | MySQL, Cloud SQL for MySQL, MariaDB, Vitess/PlanetScale, **Dolt** (`dolt sql-server`) |
| `art.postgres` | Postgres, Cloud SQL for Postgres, AlloyDB, CockroachDB, **DoltgreSQL** |

So `appProtocol` names the wire — it is what the broker (LLO) has to handle,
and it is the same whatever answers. The **engine** is a property of the
target, and the two are checked against each other: a target whose engine does
not speak the connection's wire fails the build.

*Amended 2027-01-01:* of a database that Cloud SQL runs, `cluster.toml` does not
say the engine, so the build has nothing to check. The inputs say it, and
`inspect` reports the connection as `contradicted` where the two differ (§1,
amendment of that date).

```toml
[[connections]]
from        = "orders"
name        = "orders-db"
appProtocol = "art.mysql"
[[connections.targets]]
env    = "local"
bundle = "dolt"                     # engine = "dolt", declared on the bundle
database = "orders"
branch   = "dev-${USER}"            # Dolt-only component
[[connections.targets]]
env        = "gcp"
cloudSql   = "proj:us-central1:orders"   # engine = "cloudsql-mysql"
database   = "orders"
vaultSlice = "orders-db-iam"
```

What that buys for the dev-environment use case: GCP runs Cloud SQL for MySQL,
locally the same service talks to Dolt, and the dev database is
**branchable** — seed data is a commit, a developer's experiments live on their
own branch, and "reset my DB" is a checkout. The service is unchanged because
it only ever spoke MySQL.

Rules:

- **`database` and `branch` are structured target components, never a DSN**
  (ADR-0051). Dolt addresses a branch as part of the database name
  (`orders/dev-alice`); the emitter composes that, the operator does not.
  `branch` on a non-versioned engine fails the build rather than being ignored.
- **Wire compatibility is a claim to verify, not assume.** Dolt's MySQL
  compatibility and DoltgreSQL's Postgres compatibility are broad, not total.
  Substituting one engine for another between `local` and `gcp` is the
  operator's call; the substrate guarantees the wire matches, not that every
  query behaves identically.

**ADR-0033 still holds, and this ADR does not reopen it.** That ADR decided
*workerd does not get a MySQL client* and cloister must not acquire a direct
Dolt / MySQL / sql-server binding for **bead** access — beads arrive only over
rosary's MCP interface. Declared connections are for an **external** bundle's
own data (the Go service and its database). So:

- A SQL-wire connection (`art.mysql`, `art.postgres`) may only be declared
  `from` an external bundle, never a workerd-tier bundle. Giving a Worker a SQL
  connection requires amending ADR-0033 first.
- No connection may target the bead store. Rosary's own Dolt, if it uses one,
  is behind its MCP boundary and is not a connection cloister can see or
  declare.

### 4. What becomes derived

| Field | Derived from |
|---|---|
| `httpPort` | `ports[]` (deprecated; still parses. *Refused since 2026-12-29, [ADR-0075](0075-one-graph.md) §22.*) |
| confinement port grants | `ports[]` — never hand-written alongside them |
| `network.allowHosts` | `[]` for any bundle with connections: the endpoints are its only egress (loopback endpoints need `ley-line-open-0e73e8`) |
| `Wire.binding` env | a `connection` env source |
| `[[edges]].appProtocol` | `ports[]` + `connections` |

*Amended 2026-12-28:* no bundle writes a confinement grant
([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §9), so a port's
has only `ports[]` to come from, and `allowHosts` is `[]` for every bundle.

#### Amendment (2026-12-26): `[[edges]]` is retired

The row above derives an edge's label from the ports and connections declared
beside it, and left the table itself declarable. Nothing but a rail read it:
`lint:app-protocol` walked the rows and checked the form of each label. No
placement carried an edge, no gateway was given one, and nothing held its
`from` and `to` to names the file declares. So a row changed nothing, and a
row that named no tenant passed.

`[[edges]]` is retired, as `[[wires]]` was (ADR-0075 §9). What one tenant
reaches of another is a connection between the bundles they run in, to a port
the target declares:

| An edge declared | As a connection |
|---|---|
| `from` | `from`, the source's bundle |
| `to` | A `[[connections.targets]]` row per environment: the target's bundle and its port's name |
| `appProtocol` | The port's `appProtocol`, which the connection's must equal (§2) |
| `transport` | Derived from where the two ends run (ADR-0070 §4) |

- The parser refuses an `[[edges]]` row, whatever it holds, and says what to
  write (`WITHHELD`, `cli/lib/cluster/withheld-fields.mjs`). The published
  schema does not offer the table.
- `Cluster.edges` and `struct EdgeSpec` keep their ordinals (ADR-0004), and
  the field is always empty.
- `lint:app-protocol` goes with the rows it walked. A label is still held to
  ADR-0030 §A4's namespace by the one validator, `validateAppProtocol`
  (`cli/lib/app-protocol.mjs`), wherever one is read: the parser asks it of
  each port's and each connection's.

### 5. Multiple listeners are required

A real service binds more than one port. Cloister declares and derives the
list; confinement/v1 §4 granting a single port is an **upstream dependency**
(LLO: `ley-line-open-e2c33f`; enforcement of any listener grant is
`ley-line-open-17536d`). Cloister-side: `Confinement` gains `ports @4 :List(ConfinementPort)`
(append-only; singular `port @2` still parses as a one-element list). Until
the pinned LLO release folds a list, the rail refuses a multi-listener microvm
bundle by name, citing the dependency — fail closed, never "grant the first
one".

*Resolved for microVMs (2026-11-11):* each exposed port is its own §6 bind
grant, and confinement/v1 allows any number of them. So a multi-listener
microVM bundle needs no §4 widening, and the lowering emits one grant per
port. §4's single `port` still limits the native tier only.

## Status at acceptance (2026-11-11)

| Part | State |
|---|---|
| §1 `ports[]` and `[[connections]]` (list form) | built: schema, build-time checks, lowering to §6 grants (#283), Kubernetes lowering (#284), `cluster up` (#287) |
| `expose = "edge"` | in progress (`cloister-991e65`). An interim host relay in `cluster up` will be replaced by LLO's publish channel (`ley-line-open-797917`, `cloister-79bdeb`). |
| §1 `[bundles.*.env]` and connection-derived env | not built (`cloister-2af426`); needs LLO v0.30.0's byte-exact env channel |
| §2 per-env targets beyond `bundle` (`cloudRun`, `cloudSql`) | not built. Discovery from Terraform is researched in `docs/research/iac-graphs-as-cloister-input-2026-11-11.md`. *Since: a Kubernetes Service (2026-12-08), `cloudSql` (2027-01-01) and `cloudRun` (2027-01-02), §1.* |
| §3 engine/wire check, `database`/`branch` | not built. *Since 2027-01-01 `inspect` makes the check, of a database Cloud SQL runs (§1).* |
| Brokered connections across placements | `cloister-55424e`, on LLO Slice 1 |

## Rails shipped with the implementation

- Every `appProtocol` in the tree is consumed by an emitter.
- Port references resolve by name; connection ↔ target-port `appProtocol` match.
- Every connection resolves for every declared env.
- Env namespace: no name from two sources.
- Target engine speaks the connection's wire; `branch` only on a versioned engine.
- SQL-wire connections only `from` external bundles; none targets the bead
  store (ADR-0033).
- Bundle with connections ⇒ empty `allowHosts`; port grants derived, not
  hand-set.

## Out of scope

- The broker, its protocol handling and its placement — LLO.
- Deriving `target.gcp` values from a Terraform graph (`terraform output -json`
  → connection targets, tf resources as ADR-0027 capability providers).
  Separate ADR.
- Volumes (`StoragePolicy`), resource limits, replicas.
