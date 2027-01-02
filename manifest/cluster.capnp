# cluster.capnp — what a cluster declares.
#
# An operator writes it in `cluster.toml` (ADR-0025), one for each cluster
# directory: the bundles, the connections between them, the inputs they run,
# where each bundle is placed (ADR-0070), and the gateway's routes and
# backends. What reads the file is generated from this schema: the types it
# is checked by (src/generated/cluster.zod.ts) and the published schema an
# editor reads (schema/cluster.toml.schema.json).
# cli/lib/cluster/toml-to-cluster.mjs holds it to the rules a type cannot
# state.
#
# manifest/cloister.capnp, beside it, is the gateway's own declaration, which
# `cloister cluster generate` writes from this one, with the workerd config
# the gateway runs and the compose file (ADR-0090). Its routes, backends,
# actor, policy and vault services are the structs below, which it imports
# (ADR-0031, amended 2026-12-30). What another placement reads is made when a
# command asks for it (docs/reference/cli.md).
#
# ── Schema-evolution rules (per ADR-0004) ─────────────────────────────────
# Capnp's, quoted from capnproto.org/language.html § "Evolving Your Protocol":
#
#   - "New fields, enumerants, and methods may be added to structs, enums,
#     and interfaces, respectively, as long as each new member's number is
#     larger than all previous members." So a new field or variant is
#     appended, at the next ordinal.
#   - "You cannot change a field, method, or enumerant's number." Nor is a
#     retired field's ordinal given to a new one, which would renumber it. The
#     field stays in place, and a cluster.toml that still writes it is refused
#     by name (`WITHHELD`, cli/lib/cluster/withheld-fields.mjs).
#   - "Any symbolic name can be changed, as long as the type ID / ordinal
#     numbers stay the same." That is so of a message, which holds no names.
#     A cluster.toml, its lock and a gateway's declaration are read by name, so
#     a renamed field is another field to every file written before.

@0x801fbcc157921d1a;

# `$Traits.doc("...")` is the one-line description of a struct or field. LLO's
# schema-bridge carries it into every generated file: the `description` in the
# published cluster.toml schema (which is what an editor shows on hover), and a
# doc comment in cluster.zod.ts. The `#` comments in this file are for readers
# of this file and reach no generated output, so the two are not duplicates: a
# `$Traits.doc` says what the field IS in a sentence an operator can use, and
# the comment says why it is that way.
#
# `_traits.capnp` is LLO's annotation vocabulary
# (ley-line-open rs/ll-core/schema-spec/_traits.capnp), vendored unchanged
# beside this file so `capnp compile` resolves the import without an LLO
# checkout. schema-bridge recognises an annotation by its id, so the copy must
# keep LLO's ids.
using Traits = import "_traits.capnp";

# ── Top-level Cluster value ───────────────────────────────────────────────
#
# A consumer manifest declares one `Cluster` value. The cluster's name +
# version are mostly informational; bundles are the substantive payload.
struct Cluster $Traits.doc("A cloister cluster: its bundles, how they connect, and the gateway in front of them.") {
  metadata @0 :ClusterMetadata $Traits.doc("The cluster's name and version.");
  bundles  @1 :List(Bundle) $Traits.doc("The processes that make up the cluster.");
  # Retired by ADR-0075 §9: every edge is a `connections` row, and the name a
  # wire's source read is an env row bound to one. The parser refuses a
  # `[[wires]]` row and names the connection to write. The field keeps its
  # ordinal (ADR-0004) and is always empty.
  wires    @2 :List(Wire) $Traits.doc("Retired: write each edge as a connection. The parser refuses a wire, naming the connection to write.");
  # Retired by ADR-0078 §4: it said where compose mounted Durable Object
  # storage, for the one bundle named "cloister-router". A bundle that keeps
  # state declares it (`ExternalBundle.state`), and every placement gives it
  # at /data. The parser refuses a value and names the line that replaces it.
  # The field keeps its ordinal (ADR-0004) and is always empty; its default
  # is declared, so a file leaves the table out.
  storage  @3 :StoragePolicy = () $Traits.doc("Retired: a value is refused. Declare state on the bundle that keeps it.");
  # What the cluster composes from elsewhere: tools, skills, agent definitions
  # and bundles (ADR-0026). Each names a `ref` and a `version`, and `cloister
  # cluster resolve` fetches it, checks it and pins it in cluster.lock.toml.
  # Empty, the cluster takes nothing from elsewhere.
  inputs   @4 :List(InputSpec) $Traits.doc("External tools, skills and bundles the cluster composes, each pinned by reference and version.");
  # ── Routes (ADR-0031) ─────────────────────────────────────────────────
  #
  # What the gateway serves, which `cloister cluster generate` writes into
  # its declaration, gateway/gateway.json (ADR-0090). Empty list = no routes
  # declared.
  routes   @5 :List(Route) $Traits.doc("The HTTP routes the gateway serves.");
  # ── Gateway (ADR-0031) ────────────────────────────────────────────────
  #
  # What the operator says of the gateway itself: `struct Gateway`, below.
  #
  # Append-only ordinal per ADR-0004.
  gateway  @6 :Gateway $Traits.doc("The gateway's own identity and policy, and its vault proxy services, harness targets and skills.");
  # Retired by ADR-0069 §4 (amended 2026-12-26): nothing read an edge. What
  # one bundle reaches of another is a `connections` row, to a port the other
  # declares. The parser refuses an `[[edges]]` row and says what to write. The
  # field keeps its ordinal (ADR-0004) and is always empty.
  edges    @7 :List(EdgeSpec) $Traits.doc("Retired: write each edge as a connection. The parser refuses an edge, saying what to write.");
  # ── Connections (ADR-0069 §1, outbound; cloister-991e65) ─────────────────
  #
  # Declared outbound connections: bundle `from` dials the name `name`, and
  # each environment's target says which bundle port answers. Lowered per
  # placement (ADR-0070 §4); on the microvm placement each becomes a
  # confinement/v1 §6 connect grant with `guestPort`.
  #
  # Empty list = no declared connections (back-compat default).
  #
  # Append-only ordinal per ADR-0004.
  connections @8 :List(ConnectionSpec) $Traits.doc("Declared outbound connections: which bundle dials which bundle's port, per environment.");

  # ── Inspect (ADR-0073, amendment of 2026-11-24) ─────────────────────────
  #
  # The files the checkout supplies to `cloister inspect` (and so to the
  # plan-check Action): CRDs for the kinds cloister ships no schema for, and
  # the mapping entries that say what each kind means. Declared here rather
  # than only in flags so the checkout carries its own check: flags alone
  # would leave the list in every caller, free to differ.
  #
  # Absent = cloister's own schemas and entries only (back-compat default).
  #
  # Append-only ordinal per ADR-0004.
  inspect @9 :Inspect $Traits.doc("The CRDs and mapping files this checkout supplies to `cloister inspect`.");
}

# ── Inspect (ADR-0073, amendment of 2026-11-24) ──────────────────────────
#
# Every path is relative to cluster.toml, and inside the checkout.
struct Inspect $Traits.doc("The CRDs and mapping files this checkout supplies to `cloister inspect`.") {
  mappings @0 :List(Text) $Traits.doc("Mapping files holding entries for the kinds of object a resource holds whole, such as a custom resource in a kubernetes_manifest.");
  crds     @1 :List(InspectCrd) $Traits.doc("The CRDs the kinds are checked against, as the cluster has them.");
}

# One CRD file. A kind it defines that is defined already, by a projection
# cloister ships or (for a row naming an environment) by a row for every
# environment, must be listed in `replaces`: a declaration wins only where it
# says it does, and nothing is decided by precedence.
struct InspectCrd $Traits.doc("A CRD file, the environment it is for, and the kinds it replaces.") {
  file     @0 :Text $Traits.doc("The CRD file: `kubectl get crd <name> -o yaml`, or the vendor's release file.");
  env      @1 :Text $Traits.doc("The environment this CRD is for, named by a placement or connection row. Empty means every environment.");
  replaces @2 :List(Text) $Traits.doc("Each kind ('<apiVersion> <kind>') this file defines that is defined already, and this file replaces.");
}

struct ClusterMetadata $Traits.doc("Names the cluster.") {
  name    @0 :Text $Traits.doc("The cluster's name. Required. Compose runs the cluster as the project of this name: lower-case letters, digits, hyphens and underscores, the first a letter or a digit.");   # e.g. "art-default" — visible in container labels
  version @1 :Text $Traits.doc("The cluster's version, pinned at deploy time. Required.");   # e.g. "0.1.0" — pinned at deploy time
}

# ── Bundle: a process within the cluster ──────────────────────────────────
#
# Each bundle is ONE unit of deployment. The `kind` union says what it is
# (ADR-0089):
#
#   external — a process: its own OCI image, placed in each environment by
#              a [[bundles.placements]] row. A bundle whose image runs
#              workerd is one of these, and names its own Worker in
#              `workerdServiceName`. It is a host.
#
#   workerd  — a Worker inside another bundle's workerd: a V8 isolate in
#              that bundle's process, with no process, placement or
#              listener of its own. It names the bundle in
#              `[bundles.workerd] host`, and runs wherever its host is
#              placed.
struct Bundle $Traits.doc("One unit of deployment in the cluster.") {
  name        @0 :Text $Traits.doc("The bundle's name. Unique in the cluster, and a DNS label: lower-case letters, digits and hyphens, at most 63, with no hyphen at either end.");            # e.g. "cloister-router", "mache", "rosary"
  description @1 :Text $Traits.doc("One line describing the bundle. Appears in container labels.");            # one-line; surfaces in container labels

  kind :union {
    workerd  @2 :WorkerdBundle;    # a Worker inside its host's workerd
    external @3 :ExternalBundle;   # a process with its own image
  }

  # Tier classification per ADR-0011's three-criterion test. Hypervisor-
  # tier bundles mediate between other bundles or to the outside; they
  # cannot be removed without breaking the cluster. Cluster-tier bundles
  # are user-deployable; removing one disables a feature but leaves the
  # cluster otherwise functional.
  #
  # The emitters treat both tiers identically at the runtime layer — the
  # classification is documentation + audit, not a runtime gate.
  #
  # A bundle that declares none is of the hypervisor tier, the enum's first
  # member and so its default, and is refused until it says why
  # (`hypervisorRationale`) or names the other.
  tier @4 :Tier $Traits.doc("'hypervisor' for a bundle that mediates between other bundles or to the outside, 'cluster' for a tool bundle. Documentation and audit, not a runtime gate.");

  # Credential bindings this bundle is allowed to hold. Each entry is a
  # workerd binding NAME (e.g. "VAULT_KEK_SOURCE", "VAULT_STORE",
  # "MASTER_SK_SOURCE") declared on the matching workerd Worker in
  # config.capnp. The bundle-isolation lint reads its credential allow-
  # list from this field — NOT from a hand-edited JS table. A binding
  # that grants credential material MUST appear here or the lint
  # rejects it.
  #
  # Per math-friend review of ADR-0018 (gap 2): the closed-world
  # CREDENTIAL_BINDINGS map in the lint script could silently de-protect
  # the master key when a new credential binding name lands. Sourcing
  # the allow-list from the manifest makes the trust boundary one
  # cluster.capnp edit, not one lint-script edit, and renames the
  # decision moment to "manifest review" instead of "lint review."
  #
  # Empty list (the common case) means this bundle holds no credentials.
  # Hypervisor-tier bundles that DO hold credentials list them here, which
  # the lint holds for this repository's clusters; cluster-tier bundles MUST
  # leave it empty, which the parser holds for every cluster.
  holdsCredential @5 :List(Text) $Traits.doc("The credential bindings this bundle may hold, by binding name. Empty means it holds none. A cluster-tier bundle must leave it empty.");

  # The name of this bundle's Worker in its host's workerd config: the
  # `services[].name` there (ADR-0089 §2). An external bundle that sets it
  # says its image runs workerd, and is a host. That workerd is 1.20261014.1 or
  # later, the first to look a peer's name up when it dials it, so that a host
  # finds a peer wherever it is by then (ADR-0075 §24). A `workerd` bundle must set
  # it. Following workerd, the name is private to one host: two hosts may
  # each have a Worker of one name, and two bundles of one host may not.
  # Empty for a bundle that runs no Worker (mache, rosary).
  #
  # The bundle-isolation lint joins a Worker in config.capnp to a bundle by
  # host and this name. Per math-friend review of ADR-0018 (gap 3): the
  # join was once a hand-kept alias map (`{ cloister: "cloister-router" }`)
  # that silently mis-classified bundles on rename collisions.
  workerdServiceName @6 :Text $Traits.doc("The name of this bundle's Worker in its host's workerd config. Set on an external bundle whose image runs workerd (1.20261014.1 or later), and required on a bundle of kind 'workerd'. Empty for a bundle that runs no Worker.");

  # Free-form text rationale that explains WHY this bundle is hypervisor-
  # tier (per ADR-0011's three-criterion test: mediates trust, multi-
  # bundle blast, singleton). MUST be non-empty when `tier == "hypervisor"`
  # — the parser refuses unjustified tier promotion in every cluster it reads
  # (ADR-0025, amended 2026-12-28).
  #
  # Per math-friend review of ADR-0018 (gap 1): without this gate,
  # tier=hypervisor inherits all the lint's carve-outs (Inv 1 / Inv 2 /
  # Inv 4 exemptions) and the only safeguard is human code review of
  # the manifest. Surfacing the rationale in cluster.capnp forces the
  # promotion to be reviewed as a separate decision, not buried in a
  # one-line `tier = hypervisor` field change.
  #
  # Cluster-tier bundles may leave this empty; the field is required
  # only on the promotion path.
  hypervisorRationale @7 :Text $Traits.doc("Why this bundle is hypervisor tier. Required when tier is 'hypervisor'.");

  # ── perTenant (ADR-0034 / cloister-cedcf3, ADR-0078 §6) ──────────────
  #
  # When true, the bundle runs once per tenant: each tenant a
  # `tenantDispatch` row reaches it for is given an instance of its own,
  # `<bundle>-<tenant>` (ADR-0075 §12). Compose is the placement that does
  # so (`tenantInstances`). Every other placement runs a bundle once, so the
  # parser refuses a perTenant bundle placed there, and a launch plan
  # refuses one (ADR-0078 §6).
  #
  # Default: false. The parser refuses a perTenant bundle that no tenant
  # reaches, which compose would run once too (ADR-0078 §6, amended
  # 2026-12-28).
  #
  # Append-only ordinal per ADR-0004.
  perTenant @8 :Bool $Traits.doc("When true, one instance of the bundle is produced per tenant. Requires a tenantDispatch route.");

  # ── confinement (ADR-0078 §9) ───────────────────────────────────────────
  #
  # Retired by ADR-0078 §9: it held grants of LLO's cloister/confinement/v1,
  # and no placement applied one. A bundle declares what it needs. The parser
  # refuses `[bundles.confinement]`, whatever it holds (WITHHELD,
  # cli/lib/cluster/withheld-fields.mjs), so the field holds its default,
  # which grants nothing.
  confinement @9 :Confinement $Traits.doc("Retired: a value is refused. Declare what the bundle needs: its ports, connections, workspace and state.");

  # ── ports (ADR-0069 §1, inbound; cloister-991e65) ───────────────────────
  #
  # The bundle's named inbound ports. Connections reference a port by NAME;
  # the number appears only here. On the microvm placement each port whose
  # `expose` is not "none" lowers to a confinement/v1 §6 bind grant with
  # `guestPort = port` (ADR-0070 §4). A port may instead be a unix socket
  # (`socket`, ADR-0075 §9). Only compose carries one, so a bundle that
  # exposes a socket port is placed compose wherever it runs (ADR-0075 §11).
  # Empty list = no declared ports.
  #
  # Append-only ordinal per ADR-0004.
  ports @10 :List(PortSpec) $Traits.doc("The bundle's named inbound ports. A connection refers to a port by name.");

  # ── placements (ADR-0070 §2; cloister-991e65) ───────────────────────────
  #
  # Where this bundle runs, one row per environment. A bundle with no rows is
  # placed alike in every env: "microvm" where that is its executionMode, and
  # "compose" where it is not. Append-only ordinal per ADR-0004.
  placements @11 :List(PlacementSpec) $Traits.doc("Where the bundle runs, one row per environment.");
}

# ── PlacementSpec (ADR-0070 §2 / cloister-991e65) ─────────────────────────
#
# A list keyed by `env`, not ADR-0070's original `placement.<env>` table,
# because capnp has no maps (same reason as ConnectionSpec.targets).
struct PlacementSpec $Traits.doc("Where a bundle runs in one environment.") {
  env @0 :Text $Traits.doc("The environment this row applies to, for example 'local'. Unique per bundle.");   # unique per bundle
  # "microvm" | "compose" (constructed: cloister builds the node)
  # "kubernetes" | "knative" | "cloudRun" (forwarded: a manifest or a plan that
  # its operator owns describes the node, and cloister holds that to the
  # bundle). `cloister runtime plan` lowers microvm. `cloister cluster lower`
  # writes a manifest for kubernetes and knative, and Terraform for cloudRun,
  # where there is none (ADR-0070 §2, amendment of 2027-01-01). `cloister cluster
  # k8s` holds each of the first two, and `cloister inspect` a plan of the third,
  # whose edges have strength "none".
  # Any forwarded kind may be a connection end (ADR-0074 §6). compose is a
  # service in the compose file `cloister cluster generate` writes for env
  # "compose", so a row of that kind names no other env; its ports are
  # lowered, and so is a connection between two compose bundles there.
  # "workerd" is not a placement, and is refused by
  # name: workerd is a program a placed process runs, so the bundle whose
  # image runs it is what is placed (ADR-0089 §1).
  kind @1 :Text $Traits.doc("Where the bundle's process runs. 'microvm' or 'compose': cloister builds and starts it, 'compose' for env 'compose' alone. 'kubernetes', 'knative' or 'cloudRun': cloister checks and wires a manifest it does not own.");
  # Path, relative to the cluster directory, to the operator's RENDERED
  # manifest. Forwarded kinds only, refused on constructed kinds. Cloister
  # parses it, holds what it starts and calls to cluster.toml, and copies it
  # unchanged. It never edits the operator's objects. It may be omitted when the
  # placement is described by something other than YAML (a Terraform plan):
  # `cluster lower` and `cluster k8s` then refuse the row by name, and
  # `inspect` checks it against the plan (ADR-0070 §2 amendment 2026-11-19).
  # On cloudRun it is the Terraform file `cluster lower` writes, which nothing of
  # cloister's reads, and a row with none is passed over: the operator's own
  # configuration describes the service.
  manifest @2 :Text $Traits.doc("Path, relative to the cluster directory, to the rendered manifest, for 'kubernetes' and 'knative', or to the Terraform file 'cluster lower' writes, for 'cloudRun'. Omit it when a plan describes the placement. Not allowed for 'microvm' or 'compose'.");
  # What is different about a port in this placement (ADR-0074 §7). A
  # bundle's port is what the process binds. Some placements put something in
  # front of it: a Knative Service is dialled on 80 and a Cloud Run service on
  # 443 whatever its container listens on, and a Kubernetes Service may map any
  # port to a targetPort. A
  # forwarded kind's row may say the number a peer dials and whether the port
  # can be reached from outside. A compose or microvm row may say only the
  # host port an edge port is published on (ADR-0069 §2, amendment
  # 2026-12-09). A port with no row is as the bundle's port says.
  ports @3 :List(PlacementPort) $Traits.doc("Ports that are different in this placement: dialled on another number or reached differently (forwarded kinds), or published on another host port (compose and microvm).");
  # What this bundle is CALLED in what describes this placement, when that is
  # not the bundle's own name (ADR-0074 §4). A service is often `orders` on a
  # developer's cluster and `orders-api-prod` in the cloud. A bundle and a
  # resource are the same thing when they have the same name, and this is how
  # an operator says which name that is, per environment. `inspect --env`
  # matches a rendered resource to the bundle by it, and `cluster k8s` finds
  # the bundle's workload by it where a manifest runs several (amendment of
  # 2027-01-01). Forwarded kinds only: a constructed placement is named by
  # cloister, after the bundle. Within one environment a name means one bundle.
  name @4 :Text $Traits.doc("What this bundle is called in this environment's plan or manifest, when that is not the bundle's name. 'inspect --env' matches by it, and 'cluster k8s' where a manifest runs several workloads. Forwarded kinds only.");
  # RETIRED (ADR-0091). It named the bundle whose network namespace this one's
  # container joined, and was how a gateway reached a program that serves on
  # loopback alone. The program was then on every network the gateway was on.
  # A port says `loopbackOnly` instead, and its placement presents it. The
  # parser refuses a value. The field stays for its ordinal.
  sharesNetworkOf @5 :Text $Traits.doc("Retired: a value is refused. Declare loopbackOnly on the port the bundle serves on loopback alone.");
  # Which of the workload's containers IS the bundle in this environment,
  # when what describes the placement runs more than one (ADR-0074 §4,
  # amendment of 2026-12-04). A bundle is one container. Where the plan or
  # manifest does not say which container serves (a Cloud Run job, a
  # Kubernetes pod of several), the operator says it here, as
  # `inspect --draft --container` does, and `inspect --env` and `cluster k8s`
  # compare what that container runs with the bundle. Where the plan or the
  # manifest does say, this must name that one, or the check reports the
  # contradiction. A plan's container with no name is named by its place:
  # `#1`, `#2`. Forwarded kinds only: a constructed placement runs the bundle
  # as its only container.
  # Append-only ordinal per ADR-0004.
  container @6 :Text $Traits.doc("Which of the workload's containers is the bundle in this environment, when it runs more than one. 'inspect' and 'cluster k8s' compare what that container runs with the bundle. Forwarded kinds only.");
  # What a secret the bundle reads is CALLED in this environment, and which
  # key or version is read there, when that is not what its env row says
  # (ADR-0074 §4, amendment of 2026-12-05). Each platform names secrets by
  # its own rules: Cloud Run reads one in another project as
  # `projects/{project}/secrets/{secretName}`, and a Secret Manager ID may
  # hold uppercase letters and underscores, which no Kubernetes Secret name
  # may. Every placement that lowers the row, and `inspect`, read it through
  # one function (`secretIn`, cli/lib/cluster/connections.mjs). Compose
  # reads a secret of the gateway's host from a variable of the environment
  # it runs in, and a row names that variable, which holds one value, with no
  # key or version (amendment of 2026-12-09). A microVM lowers no secret.
  # On a forwarded placement a row may also name a variable that is text, or a
  # connection's address, everywhere else: a password that is text on a
  # developer's machine is a secret in the cloud (amendment of 2026-12-31).
  # Append-only ordinal per ADR-0004.
  secrets @7 :List(PlacementSecret) $Traits.doc("Variables the bundle reads from a secret in this environment, where its env row reads the secret under another name, key or version, or, on a forwarded kind, reads none. Under compose a name is the variable that holds the secret, with no key or version. Not for a microVM.");
  # More files of this placement's manifest, each a path relative to the
  # cluster directory (ADR-0070 §2, amendment of 2026-12-08). Objects a
  # workload needs are often kept in files of their own: a ConfigMap, a
  # Secret, a ServiceAccount, or the Service beside its Deployment. A manifest
  # `cluster lower` writes holds only what cloister writes, so what the
  # operator adds to it goes in a file beside it. The placement's manifest is
  # then `manifest` and these files together: every rule that reads a
  # manifest reads all of them as one, each is copied unchanged, and
  # `kubectl apply` of the bundle's directory applies them all.
  # `cluster lower` writes `manifest` and never one of these. A list of
  # files, not a directory or a pattern: what is read is what is written here.
  # Append-only ordinal per ADR-0004.
  extraManifests @8 :List(Text) $Traits.doc("More rendered manifest files that are part of this placement, each a path relative to the cluster directory: objects kept in files of their own, such as a ConfigMap or a Secret the workload reads. They are read, checked and copied with 'manifest', which the row must also name.");
}

struct PlacementSecret $Traits.doc("The secret one of the bundle's variables is read from in one placement, and the key or version read there.") {
  variable @0 :Text $Traits.doc("The name of one of the bundle's env rows. Once per placement. Under compose, one that reads a secret.");
  secret @1 :Text $Traits.doc("What the secret is called in this environment; under compose, the variable that holds it. Empty means the name its env row gives, so a variable whose env row reads no secret needs it.");
  secretKey @2 :Text $Traits.doc("The key or version read in this environment. Empty means the one its env row reads. Not under compose, where a variable holds one value.");
}

struct PlacementPort $Traits.doc("What is different about one port in one placement: the number it is dialled on, whether it can be reached from outside, or the host port it is published on.") {
  name @0 :Text $Traits.doc("The name of one of the bundle's ports.");
  port @1 :UInt16 $Traits.doc("The number a peer dials in this placement. The workload still listens on the bundle port's own number. 0 means the same number. Forwarded kinds only.");
  # Whether the port can be reached from outside in THIS placement, when that
  # differs from the bundle's port. A service that is public in production is
  # usually internal on a developer's cluster: the bundle's port says "edge",
  # and the local placement's row says "cluster". Empty means as the port says.
  expose @2 :Text $Traits.doc("'cluster' or 'edge' for this placement only. Empty means as the bundle's port says. Forwarded kinds only.");
  # The port on the host an edge port is published on, when it is not the
  # port's own number (ADR-0069 §2, amendment 2026-12-09). Compose publishes
  # 127.0.0.1:<hostPort> to the container's port, and `cluster up` relays it
  # to a microVM's bind socket. The workload still listens on the bundle
  # port's number, and a peer in the placement still dials it there: only the
  # host's side moves. A forwarded kind publishes nothing on a host port, so
  # it takes none. In one environment each host port publishes one bundle
  # port. Append-only ordinal per ADR-0004.
  hostPort @3 :UInt16 $Traits.doc("The host port an edge port is published on, at 127.0.0.1, in a compose or microvm placement. The workload still listens on the bundle port's own number. 0 means the same number.");
}

# ── PortSpec (ADR-0069 §1 / cloister-991e65) ─────────────────────────────
#
# One named inbound port: a TCP number or a unix socket, exactly one of the
# two (ADR-0075 §9). Names, numbers and sockets are each unique per bundle —
# checked by toml-to-cluster, since capnp cannot.
struct PortSpec $Traits.doc("One named inbound port: a TCP port, or a unix socket.") {
  # An IANA service name, the rule Kubernetes holds a container port's name
  # to (`IsValidPortName`): at most 15 characters of a-z, 0-9 and hyphen,
  # with a letter, and no hyphen at either end or two in a row. The lowering
  # writes it as the container port's name on kubernetes, and the parser
  # refuses any other name (`portNameProblem`, cli/lib/cluster/connections.mjs).
  name @0 :Text $Traits.doc("The port's name. Unique per bundle. Connections refer to it.");
  port @1 :UInt16 $Traits.doc("The TCP port number. Unique per bundle. 0 when the port is a unix socket.");
  # ADR-0030 §A4 label (`art.*` blessed set or `x-<vendor>-*`). A connection to
  # this port must declare the same label.
  appProtocol @2 :Text $Traits.doc("What is spoken on the port: a blessed 'art.*' label such as 'art.http' or 'art.grpc', or a vendor 'x-' label. A connection to this port must declare the same label.");
  # Who may reach it: "none" | "cluster" | "edge". "" means "none" (ADR-0069
  # §2 defines them). "none": no channel, not a connection target. "cluster":
  # reachable only through declared connections. "edge": that, plus from
  # outside — on microvm, `cluster up` publishes it on the host at
  # 127.0.0.1:<port> (loopback only), or at the `hostPort` its placement row
  # names; compose does the same, and publishes no other port; on kubernetes
  # the bundle's manifest says which callers reach it, and `cluster k8s` holds
  # it to opening no other port (ADR-0070 §3); on knative it is Knative's route
  # from outside. A socket port is never "edge": publishing is of a TCP number.
  expose @3 :Text $Traits.doc("Who may reach the port. 'none': nobody, and it cannot be a connection target. 'cluster': only through declared connections. 'edge': also from outside. Empty means 'none'.");
  # The listener is a unix socket at this path, not a TCP number (ADR-0075
  # §9). Compose mounts the socket's directory into the bundle and into each
  # bundle with a connection to the port, and into nothing else (§5, §11), so
  # a directory of the bundle's own is what holds the socket:
  # /run/cloister-uds/<bundle>/ by convention.
  # Append-only ordinal per ADR-0004.
  socket @4 :Text $Traits.doc("The absolute path of the unix socket the bundle listens on, in place of a TCP number. Unique per bundle. Only compose carries it.");
  # The program serves this port on loopback alone, whatever address it is told
  # (ADR-0091). It is a fact about the program, so it is declared here and on
  # no placement: the address each placement gives the port is then on
  # loopback, and where the bundle's peers are on a network, the placement
  # presents the port to them. A microVM's runner does (confinement/v1 §6),
  # and compose does with a relay in the bundle's network namespace.
  # Append-only ordinal per ADR-0004.
  loopbackOnly @5 :Bool $Traits.doc("The program serves this port on loopback alone, whatever address it is told. The placement presents the port to the bundle's peers. A TCP port only.");
}

# ── ConnectionSpec (ADR-0069 §1 / cloister-991e65) ───────────────────────
#
# One declared outbound connection. Named ConnectionSpec, not Connection,
# because `Connection` (ADR-0051, above) already names a different concept:
# how cloister reaches an INPUT. This is how one bundle reaches ANOTHER.
#
# (from, name) is unique; `targets` holds one row per environment. ADR-0069
# sketched `[connections.target.<env>]` tables; capnp has no maps, so the
# surface is a list keyed by `env`.
struct ConnectionSpec $Traits.doc("One declared outbound connection from a bundle to another bundle's port.") {
  from @0 :Text $Traits.doc("The bundle that dials.");          # the dialling bundle
  name @1 :Text $Traits.doc("The connection's name. Unique per from bundle.");          # the connection's name, unique per `from`
  appProtocol @2 :Text $Traits.doc("What is spoken. Must equal the target port's appProtocol.");   # must equal the target port's appProtocol
  targets @3 :List(ConnectionTarget) $Traits.doc("Which bundle port answers, one row per environment.");
  # ADR-0070 §3: "" (no floor) | "none" | "policy" | "capability". An edge's
  # strength in an env is the meet of its two ends' placements (microvm =
  # capability, kubernetes = policy, knative and all else = none). An edge
  # between two bundles of one host leaves no process, and is read from the
  # host instead: `capability` to a Worker it runs for another bundle, `none`
  # to its own (ADR-0089 §4). An edge out of a host is its host's, and `none`
  # where the host's process is not shown to carry it for the declaring
  # Worker alone (ADR-0089 §4, amended 2026-12-08). Below this floor the
  # build fails by name.
  # Append-only ordinal per ADR-0004.
  minStrength @4 :Text $Traits.doc("The weakest enforcement this edge may have: 'none', 'policy' or 'capability'. The build fails if what holds the edge delivers less: the two ends' placements, or their host for an edge inside one workerd. Empty means no floor.");
}

# One environment's answer to a connection: a bundle's port, or exactly one of
# what stands in place of one, which cloister does not place (ADR-0069 §1): a
# Kubernetes Service (amendment of 2026-12-08), a database that Cloud SQL runs
# (amendment of 2027-01-01), or a service on Cloud Run (amendment of 2027-01-02).
struct ConnectionTarget $Traits.doc("What answers a connection in one environment: a bundle's port, or what cloister does not place: a Kubernetes Service, a database that Cloud SQL runs, or a service on Cloud Run.") {
  env @0 :Text $Traits.doc("The environment, for example 'local'. Unique within a connection.");      # e.g. "local", the name a command takes as `--env`; unique within a connection
  bundle @1 :Text $Traits.doc("The target bundle. Never the connection's own from bundle. Empty when the target is no bundle's.");   # a declared bundle, never the connection's `from`
  port @2 :Text $Traits.doc("The name of a port on the target bundle whose expose is not 'none'. Empty when the target is no bundle's.");     # a port NAME on `bundle`, whose expose is not "none"
  # A Service in the cluster that is no bundle, such as one the operator runs
  # by hand, named the way the cluster names it. Only a bundle placed
  # kubernetes or knative in this env may dial one: a cluster DNS name is
  # answered inside the cluster. Nothing cloister writes holds the edge, so
  # its strength is "none" (ADR-0070 §3).
  # Append-only ordinal per ADR-0004.
  kubernetesService @3 :KubernetesServiceTarget = () $Traits.doc("A Kubernetes Service cloister does not place, in place of bundle and port. Only a bundle placed kubernetes or knative in this env may name one.");
  # A database beside a program on Cloud Run, which on a local cluster is a
  # bundle of its own. Only a bundle placed cloudRun in this env may name one:
  # its Terraform has the address, which the instance's operator gives
  # (ADR-0070 §2), and every other placement is given an address by cloister,
  # which an instance's connection name is not. Nothing cloister writes holds
  # the edge, so its strength is "none" (ADR-0070 §3).
  # Append-only ordinal per ADR-0004.
  cloudSql @4 :CloudSqlTarget = () $Traits.doc("A database that Cloud SQL runs, in place of bundle and port. Only a bundle placed cloudRun in this env may name one.");
  # A service that another configuration makes, such as another team's, which on
  # a local cluster is a bundle that stands in for it. Only a bundle placed
  # cloudRun in this env may name one, as with a database: every other placement
  # is given an address by cloister, and these three names are not one. Nothing
  # cloister writes holds the edge, so its strength is "none" (ADR-0070 §3).
  # Append-only ordinal per ADR-0004.
  cloudRun @5 :CloudRunTarget = () $Traits.doc("A service on Cloud Run that cloister does not place, in place of bundle and port. Only a bundle placed cloudRun in this env may name one.");
}

# The cluster's own name for a Service: its name and namespace, which its DNS
# name is made of, and the port number a caller dials. A number, not the
# port's name: cloister does not read the Service, and an address states the
# number (ADR-0069 §1, amendment of 2026-12-08).
struct KubernetesServiceTarget $Traits.doc("A Service in the cluster that is no bundle: its name, its namespace and the port a caller dials.") {
  # A DNS-1123 label: the widest name the API gives a Service. Without
  # KEP-5311's relaxed validation it also starts with a letter (DNS-1035), and
  # the Service exists already, so that is the cluster's to hold, not cloister's.
  name @0 :Text $Traits.doc("The Service's name, a DNS-1123 label.");
  namespace @1 :Text $Traits.doc("The Service's namespace: a DNS-1123 label. Not the namespace of a bundle placed kubernetes, which holds the Services of that bundle's manifest alone.");
  port @2 :UInt16 $Traits.doc("The Service port a caller dials (its spec.ports[].port), 1-65535.");
}

# Google's own name for an instance wherever a client names it, its connection
# name, and the port number a caller dials there. What the instance runs is not
# declared: the connection says which wire is spoken, and `cloister inspect`
# compares it with the engine where its inputs hold the instance (ADR-0069 §1,
# amendment of 2027-01-01, and §3).
struct CloudSqlTarget $Traits.doc("A database that Cloud SQL runs: its instance's connection name and the port a caller dials.") {
  instance @0 :Text $Traits.doc("The instance's connection name, <project>:<region>:<instance>, as the Google Cloud console and the provider's connection_name give it.");
  port @1 :UInt16 $Traits.doc("The port a caller dials, 1-65535: 5432 of PostgreSQL, 3306 of MySQL.");
}

# Google's own name for a service, `projects/{project}/locations/{region}/
# services/{name}`, in its three parts. Two services may have one name, in two
# projects or in two regions, so each part is given. It is called at 443, where
# Cloud Run answers whatever its container listens on (ADR-0069 §1, amendment of
# 2027-01-02).
struct CloudRunTarget $Traits.doc("A service on Cloud Run that cloister does not place: its name, its region and its project.") {
  name @0 :Text $Traits.doc("The service's name.");
  region @1 :Text $Traits.doc("The region it runs in, for example 'us-central1'.");
  project @2 :Text $Traits.doc("The project it is in, by its ID or its number.");
}

enum Tier {
  hypervisor @0;   # cloister-router, BeadStore DO, TrustStore DO, BlobStore DO, notme
  cluster    @1;   # mache, rosary, crumb, llo, future tool bundles
}

# ── WorkerdBundle: a Worker inside its host's workerd (ADR-0089 §3) ───────
#
# A hosted Worker is a V8 isolate in another bundle's process. What only a
# process has, it does not declare: a placement row, a port with a number
# or a socket, `perTenant`, limits. It runs where its host is placed, inside
# its host's isolation boundary.
#
# Its service entry in the host's workerd config is written by hand there,
# and the bundle claims it by name (`workerdServiceName`). No committed
# cluster declares one yet.
struct WorkerdBundle $Traits.doc("A bundle that runs as a Worker inside another bundle's workerd.") {
  # Retired (ADR-0089 §3). Its comment said the path was compiled into the
  # router's image, and nothing read it: a Worker's code is declared where
  # workerd reads it, in its host's config. The ordinal stays (ADR-0004),
  # and the parser refuses it, whatever its value (WITHHELD,
  # cli/lib/cluster/withheld-fields.mjs).
  entryPoint @0 :Text $Traits.doc("Retired: a value is refused. The host's workerd config declares the Worker's code.");

  # The bundle whose workerd this Worker runs in: an external bundle that
  # names a Worker of its own. The one place "inside" is written; every
  # question about it is asked through `hostOf` (cli/lib/cluster/hosts.mjs).
  host @1 :Text $Traits.doc("The bundle whose workerd this Worker runs in. Required. It names an external bundle that sets workerdServiceName.");

  # A hosted Worker holds connections the way its host's Worker does
  # (ADR-0075 §14): each row bound to a connection is a service binding of
  # the row's name. A Worker reads no environment variable, so a row with a
  # literal value or a secret is refused.
  env @2 :List(EnvVar) $Traits.doc("The connections this Worker reads, one row each: the row's name is the service binding, and 'connection' names the connection it is bound to.");
}

# ── ExternalBundle: an image of its own ───────────────────────────────────
#
# A bundle that has an OCI image of its own, which its placement in each
# environment runs.
struct ExternalBundle $Traits.doc("A bundle that runs its own image, as a process placed in each environment.") {
  # OCI image reference, e.g. "cloister:0.1.0" or
  # "ghcr.io/agentic-research/mache:0.8.0". Resolved by the runtime's
  # image pull; not validated at compile time.
  image @0 :Text $Traits.doc("The OCI image reference.");

  # Retired by ADR-0075 §22, both of them: a port row says where a bundle
  # listens, what is spoken there and who may reach it, and these said the
  # first alone. The parser refuses a value; each keeps its ordinal (ADR-0004).
  ipcSocket @1 :Text $Traits.doc("Retired: a value is refused. Declare the socket as a port.");
  httpPort @2 :UInt16 $Traits.doc("Retired: a value is refused. Declare the port.");

  # Command-line arguments. With entryPoint they follow it; without one they
  # replace the image's own arguments, and the image's entrypoint runs them.
  # Every placement lowers the two the same way (`startOf`,
  # cli/lib/cluster/connections.mjs).
  #
  # Where a port listens is its placement's to say, not the bundle's: the
  # loopback in a microVM guest or another's namespace, every address on a
  # network peers dial (ADR-0078 §5). An argument names it with a token,
  # ${CLOISTER_ADDR_<port>} (host:number), ${CLOISTER_HOST_<port>} or
  # ${CLOISTER_PORT_<port>}, <port> one of the bundle's TCP ports, and each
  # placement writes the address in. An env row's value names it the same
  # way, for a program that is told where to listen by a variable.
  #
  # So is where a connection is dialled. A program that takes an address as one
  # URL in a variable has an env row bound to the connection. One that takes it
  # in an argument, a host and a port apart, or inside a text of its own names
  # the connection there: ${CLOISTER_CONNECTION_URL_<connection>} (what such a
  # row holds), ${CLOISTER_CONNECTION_ADDR_<connection>} (host:number),
  # ${CLOISTER_CONNECTION_HOST_<connection>} or
  # ${CLOISTER_CONNECTION_PORT_<connection>}, in an argument or a value.
  # "${CLOISTER_" is read nowhere else.
  args @3 :List(Text) $Traits.doc("Command-line arguments, passed as written: after entryPoint, or, with none, to the image's entrypoint in place of its own arguments. ${CLOISTER_ADDR_<port>}, ${CLOISTER_HOST_<port>} and ${CLOISTER_PORT_<port>} become where the placement has that port listen, and ${CLOISTER_CONNECTION_ADDR_<connection>}, ${CLOISTER_CONNECTION_HOST_<connection>}, ${CLOISTER_CONNECTION_PORT_<connection>} and ${CLOISTER_CONNECTION_URL_<connection>} where it has the bundle dial that connection.");

  # Environment variables to set inside the container. KV pairs.
  env @4 :List(EnvVar) $Traits.doc("Environment variables to set for the bundle. Stored in clear, so not for secrets.");

  # The binary the bundle starts, in place of the image's entrypoint; the
  # image's own arguments are then not passed either, in any placement.
  # Host-runtime launch-plan emission needs it absolute, and refuses to guess
  # it from a bundle name or mutable image tag.
  entryPoint @5 :Text $Traits.doc("The binary the bundle starts, in place of the image's entrypoint; the image's own arguments are then not passed. Absolute, and required, for a microvm bundle.");

  # Enforcement backend requested by the operator. Current values are
  # "microvm" and "process"; the host runtime selects exactly and never
  # substitutes a weaker backend. The parser refuses any other value, and a
  # bundle the host runtime does not run may leave it out.
  #
  # "microvm" is the POSTURE; "process" is a bundle not yet a guest
  # (ADR-0062, ADR-0080). They are not peers: one isolates, the other does
  # not, and a schema that presents them as equal choices is how four of five
  # bundles ended up unisolated without anyone deciding to. What "process"
  # lacks is engineering, never an impossibility.
  executionMode @6 :Text $Traits.doc("'microvm' to run as a guest in a microVM, or 'process' for a bundle that is not yet a guest. 'process' needs executionModeRationale.");

  # What this bundle needs that no guest placement gives it yet, and the work
  # that ends that. Required whenever executionMode is "process"; ignored
  # otherwise. Per ADR-0062 as amended by ADR-0080: the rationale names its
  # exit (a bead, an issue in a named repository, or an ADR), and no
  # exemption is structural or permanent, because each is an engineering
  # effort to finish.
  #
  # The parser checks PRESENCE, not prose: that a reason is given, in every
  # cluster it reads. The lint checks that it names an exit, for this
  # repository's, and not that it is the right one. That is enough. When this
  # field was introduced, two bundles holding the cluster's highest-value
  # secrets had no reason at all, and writing one down is what revealed that
  # nobody had decided rather than that anybody had.
  #
  # Same shape and precedent as `hypervisorRationale` on Bundle (ADR-0011).
  executionModeRationale @7 :Text $Traits.doc("What this bundle needs that no guest placement gives it yet, and the work that ends that: a bead, an issue or an ADR. Required when executionMode is 'process'.");

  # How long the workload runs (ADR-0074 §7). "service" runs until it is
  # stopped and may be reached on its ports. "job" runs to completion.
  # Empty means "service", which is what every bundle was before this field.
  # A placement emitter picks the object from it: on Kubernetes a Deployment
  # and a Service, or a Job.
  runs @8 :Text $Traits.doc("'service' to run until stopped, or 'job' to run to completion. Empty means 'service'.");

  # The operator's workspace, as a need the bundle declares once (ADR-0078).
  # The bundle is given it at /work, which is where ley-line-open serves a
  # workspace to a microVM guest, so its arguments name /work whatever runs
  # it. "read" or "write"; empty means none. Every placement provides it or
  # refuses by name: compose bind-mounts ${CLOISTER_WORKSPACE:-.} there and
  # runs the bundle as its owner, and a microvm plan carries it for the host
  # runtime, which refuses it until it can serve a workspace (cloister-dc4a53).
  # It is never dropped.
  workspace @9 :Text $Traits.doc("The operator's workspace, given to the bundle at /work: 'read' or 'write'. Empty means none.");

  # The most CPU and memory the bundle may use, declared once (ADR-0088). A
  # value, so the same in every environment (ADR-0074 §4): a placement row has
  # no field for it. Every placement applies the number declared, exactly,
  # or refuses by name: Kubernetes and Knative as the container's
  # resources.limits, compose as a CFS quota and a byte count, a microVM
  # through the launch plan. Cloud Run is checked against it by inspect. The
  # default, an empty table, is declared here so a file or a value that leaves
  # it out is read as declaring none.
  limits @10 :BundleLimits = () $Traits.doc("The most CPU and memory the bundle may use, the same in every placement.");

  # State the bundle keeps across runs, as a need it declares once (ADR-0078
  # §4). The bundle is given it at /data, which is where ley-line-open mounts
  # a microVM guest's state (confinement/v1 `guestState`), so it keeps what
  # must outlive a run beneath /data whatever runs it. Whatever it writes
  # anywhere else ends with the run.
  #
  # The value names the state, not the bundle: renaming the bundle keeps its
  # state, except on Kubernetes, where its claim is in a namespace of the
  # bundle's name. A new name starts empty. A perTenant bundle keeps one per tenant,
  # "<state>-<tenant>". A name is a DNS-1123 label, which a compose volume, a
  # guest state namespace and a Kubernetes claim all admit, and two bundles
  # never name one state. Empty means the bundle keeps none.
  #
  # Every placement gives it or refuses by name: compose mounts a named volume
  # there, and kubernetes a claim of its name, which one pod at a time has. How
  # much that claim asks for is its manifest's to say, since it differs by
  # environment. A microvm or process plan is refused until the pinned
  # ley-line-open can give a guest its state (ley-line-open#600). knative and
  # cloudRun are refused when cluster.toml is parsed.
  state @11 :Text $Traits.doc("The name of the state the bundle keeps across runs. Every placement gives it at /data or refuses the bundle. Empty means it keeps none.");

  # Hosts outside the cluster, as a need the bundle declares once (ADR-0078
  # §10). "any" is any address outside it, and the one value: nothing holds a
  # bundle to a host by its name yet (cloister-1569a0). Empty means the bundle
  # calls none, and a placement that can hold it to that does.
  #
  # Compose gives a bundle that declares it a network with a way out, and any
  # other internal networks alone. The gateway's Worker is sent to workerd's
  # `internet`, or to no network, by what its host declares. A microVM guest
  # has its channels and no other network, so a bundle that declares it is
  # refused there when cluster.toml is parsed. `cloister cluster graph` says
  # what holds each bundle of an environment.
  outside @12 :Text $Traits.doc("The hosts outside the cluster the bundle calls: 'any'. Empty means it calls none, and a placement that can hold it to that does.");

  # Root, as a need the bundle declares once (ADR-0078 §11). Its program is
  # started as root, whatever user its image names, and keeps root's rights
  # over the files and users of its own container: it may change a file's
  # owner, read and write what another user owns, and go on as another user. An
  # official database image does so with its data. It is given no other right of
  # root's: no raw socket, no device, no change to a network or a mount.
  #
  # Left out, the program runs as the user its image names, with none of root's
  # rights, and gains none. Compose and the manifest `cloister cluster lower`
  # writes hold it to that; a microVM's guest is root of a kernel of its own,
  # which cloister takes nothing from. The right to listen at a port below 1024
  # is its port row's to give, and no part of this.
  needsRoot @13 :Bool $Traits.doc("Whether the bundle's program needs root. It is then started as root, with root's rights over the files and users of its own container alone. False means it runs with none of root's rights.");
}

# Each value is a Kubernetes quantity, read as one exact number: a CPU limit
# is a whole number of millicores, a memory limit a whole number of bytes,
# and toml-to-cluster refuses any other value rather than round it
# (ADR-0088 §2). "0.5" and "500m" are the same value.
struct BundleLimits $Traits.doc("The most CPU and memory the bundle may use. Each is a Kubernetes quantity; empty means none declared.") {
  cpu @0 :Text $Traits.doc("CPU cores, as a Kubernetes quantity: '2', '0.5' or '500m'. A whole number of millicores. Empty means none declared.");
  memory @1 :Text $Traits.doc("Memory, as a Kubernetes quantity: '512Mi' or '1G'. A whole number of bytes. Empty means none declared.");
}

# One environment variable, whose value comes from exactly one of three
# places (ADR-0074 §7). This is what lets one bundle be lowered to any
# placement: only a literal is the same everywhere.
#
#   value       a literal. The same in every placement, but for each address it
#               names, of one of the bundle's own ports or of one of its
#               connections, as an argument does (`args`, ADR-0078 §5).
#   connection  the address of one of this bundle's connections. Different in
#               every placement (a cluster DNS name, a route, a socket), so
#               the bundle holds the BINDING and each emitter writes the
#               address for the placement it lowers.
#   secret      a reference to a named secret. The reference is carried; the
#               value is never in this file.
#
# toml-to-cluster refuses a row that sets more than one of them. A placement
# may read a variable from a secret where its row gives text or an address
# (`PlacementSpec.secrets`).
# One source for the value: `value`, `connection` or `secret`. `secret` WITH
# `connection` is not two sources. The value comes from the secret, and
# `connection` says what it is: the address of that connection, kept in a
# secret because it holds a credential (a database URL). cloister never reads
# the value, so the edge is declared, not observed, and reports say so
# (ADR-0074 §7 amendment 2026-11-19).
struct EnvVar $Traits.doc("One environment variable. Its value is a literal, the address of a connection, or a secret reference. A secret may also name the connection whose address it holds.") {
  name  @0 :Text $Traits.doc("The variable's name. Not empty, and without '=' or NUL.");
  value @1 :Text $Traits.doc("The value, passed as written. Stored in clear. ${CLOISTER_ADDR_<port>} and ${CLOISTER_CONNECTION_ADDR_<connection>}, and the others that args takes, become the placement's address of that port or connection of the bundle's. Leave empty when connection or secret is set.");
  connection @2 :Text $Traits.doc("The name of one of this bundle's connections. Alone: the variable is set to that connection's address in the placement being lowered. With secret: the secret holds that address, and nothing is written.");
  # Appended to the address as written, e.g. "/sweep". Only with `connection`.
  path @3 :Text $Traits.doc("Text appended to the connection's address, for example '/api'. Only with connection.");
  secret @4 :Text $Traits.doc("The name of a secret the value is read from. The value itself is never stored here.");
  secretKey @5 :Text $Traits.doc("The key or version inside the secret. Only with secret. Empty reads 'latest'.");
}

# ── Confinement: retired (ADR-0078 §9) ──────────────────────────────────────
#
# Four of the grants of LLO's cloister/confinement/v1 manifest, its §2 to §5,
# which a bundle could declare and no placement applied. The structs keep their
# ordinals (ADR-0004).
#
# Their default denies every one, and a launch plan's confinement begins with it
# (`NO_GRANT`, cli/lib/cluster/isolation.mjs). `cloister runtime plan` adds the
# §6 socket grants it derives from the bundle's ports and connections
# (ADR-0070 §4), and nothing of §2 to §5.
struct Confinement $Traits.doc("Retired: a bundle declares what it needs, not what it may touch (ADR-0078 §9).") {
  fs               @0 :ConfinementFs $Traits.doc("Filesystem access.");
  network          @1 :ConfinementNetwork $Traits.doc("Outbound network access.");
  port             @2 :ConfinementPort $Traits.doc("The one port the bundle may listen on.");
  # §5 credentialSource: a keystore URL (e.g. "keychain://…"). "" = no
  # credential vending.
  credentialSource @3 :Text $Traits.doc("The vault backend the bundle's credentials come from, for example 'keychain://...'. Empty means none.");
}

# §2 fs.allow — path prefixes at directory boundaries. mode "" = read-only,
# "rw" = read-write. Empty/omitted list = deny all filesystem access.
struct ConfinementFs $Traits.doc("Filesystem paths the bundle may use.") {
  allow @0 :List(FsAllowEntry) $Traits.doc("Path prefixes the bundle may use. Empty denies all filesystem access.");
}
struct FsAllowEntry $Traits.doc("One allowed path.") {
  path @0 :Text $Traits.doc("The path prefix.");
  mode @1 :Text $Traits.doc("Empty for read-only, 'rw' for read and write.");   # "" (read-only) | "rw"
}

# §3 network.allowHosts — egress hostname allow-list ("*." wildcard prefix
# permitted; other wildcards rejected). Empty/omitted = no egress at all.
struct ConfinementNetwork $Traits.doc("Hosts the bundle may connect to.") {
  allowHosts @0 :List(Text) $Traits.doc("Hostnames the bundle may reach. A leading '*.' matches subdomains. Empty denies all egress.");
}

# §4 port.bind — a single listener port the bundle may bind (1024-65535; 0 = no
# listener) + optional bind address (default 127.0.0.1).
struct ConfinementPort $Traits.doc("The listener the bundle may bind.") {
  bind    @0 :UInt16 $Traits.doc("The port, 1024 to 65535. 0 means no listener.");
  address @1 :Text $Traits.doc("The address to bind. Empty means 127.0.0.1.");
}

# ── Wire: retired (ADR-0075 §9) ─────────────────────────────────────────────
#
# A wire said "bundle A reaches bundle B through the name BINDING". That is a
# connection whose source sits above its target, and two declarations of one
# edge are two places for it to drift, so a wire is written as a connection:
#
#   - BINDING is an env row on A, `{ name = BINDING, connection = <name> }`;
#   - B is the port B declares for the listener the wire reached;
#   - the transport is derived from where A and B run, never declared.
#
# The parser refuses a `[[wires]]` row and prints the connection to write.
# The struct and the Cluster field keep their ordinals, per ADR-0004: a
# consumer built against an older schema still parses, and finds no wires.
struct Wire $Traits.doc("Retired: a wire is written as a connection (ADR-0075 §9).") {
  from    @0 :Text $Traits.doc("The source bundle.");        # source bundle name
  to      @1 :Text $Traits.doc("The target bundle.");        # target bundle name
  binding @2 :Text $Traits.doc("The binding name the source uses to reach the target.");        # env var name on `from`'s container

  # What a wire declared as its transport. A connection's carrier is derived
  # from where its two ends run (ADR-0075 §9), so nothing reads this.
  transport :union {
    uds        @3 :Void;   # capnp ToolCall over UDS (default, intra-cluster)
    leylineNet @4 :Void;   # signed capnp + AEAD (cross-cluster; future)
  }
}

# ── StoragePolicy: retired (ADR-0078 §4) ────────────────────────────────────
#
# It named the path compose mounted Durable Object storage at, for the one
# bundle named "cloister-router", and that path had to agree with apko.yaml
# and config.capnp with nothing holding the three together. A bundle that
# keeps state declares it on its external facet (`state`), and is given it
# at /data in every placement; where the image keeps its files beneath /data
# is the image's own business, and `lint:bundle-isolation` Inv 20 holds the
# gateway's workerd config to it. The struct stays for the field's ordinal.
struct StoragePolicy $Traits.doc("Retired: a value is refused. Declare state on the bundle that keeps it.") {
  doStoragePath @0 :Text $Traits.doc("Retired: a value is refused. Declare state on the bundle that keeps it.");
}

# ── InputSpec: composable tool / skill / agent-def inputs ────────────────
#
# ADR-0026 + cloister-cf7a3b. Operator declares external inputs by
# logical name (`name`) + addressable reference (`ref`) + the version its
# server.json states (`version`). `cloister cluster resolve` fetches each,
# checks it and pins it in cluster.lock.toml.
#
# An input is fetched by its `ref` alone, and no signature is checked: asking a
# registry for a name, and checking who signed what it gives, are later phases
# of ADR-0026 (docs/adr/0026-tool-composition-model.md).

struct InputSpec $Traits.doc("An external tool, skill or bundle the cluster composes.") {
  # Logical name used as the inputs-block key in cluster.toml. Must be
  # unique within the cluster. e.g. "rosary", "mache", "python-tools".
  name @0 :Text $Traits.doc("The input's name. Unique in the cluster. In cluster.toml it is the key of the [inputs.<name>] table.");

  # The input's server.json, named by a URL the resolver reads by its
  # grammar before it fetches anything (`readRef`,
  # cli/lib/cluster/resolve-inputs.mjs; ADR-0026, amended 2026-12-23):
  #   - "file:///abs/path/server.json" — local filesystem (dev escape hatch)
  #   - "https://host/path/server.json" — direct HTTPS fetch
  #   - "github://owner/repo[/path]@<git-ref>" — a file of a GitHub
  #     repository at a git ref; with no path, the root server.json
  # A registry name (`io.github.<owner>/<name>`, as a server.json's `name`
  # writes it) is resolved by asking a registry (Phase 2, ADR-0016), which
  # the resolver does not do yet.
  ref @1 :Text $Traits.doc("Where the input's server.json is read from: a file, https or github URL.");

  # The version the input's server.json states, as it writes it. The ref
  # chooses the document, so this chooses nothing: it is a check on the
  # document, which the resolver refuses when it states another (ADR-0026,
  # amended 2026-12-27). Empty string = no check. The lock records the version
  # the document states either way.
  version @2 :Text $Traits.doc("The version its server.json states. The resolver refuses a server.json that states another. Empty checks none.");

  # Optional: pre-resolved digest. When present, the resolver MUST
  # verify the fetched bytes match this digest (defense against
  # registry / network tamper). Format: "sha256:<hex>".
  # Empty string = no pin; resolver writes one to cluster.lock.toml.
  digest @3 :Text $Traits.doc("The expected digest, as 'sha256:<hex>'. The fetched bytes must match it. Empty means the resolver pins one in cluster.lock.toml.");

  # Optional: dev-loop override pointing at a local checkout.
  # Format: "file:///abs/path". CI rejects manifests with non-empty
  # `from` (per ADR-0026 §"Why filesystem from = ... is the dev-loop
  # escape only"). Empty string = use `ref` resolution.
  from @4 :Text $Traits.doc("A local checkout to use while developing, as a file URL. It overrides ref, so it must not be committed.");


  # ── Lego-blocks capability declarations (ADR-0027) ──
  #
  # The substrate-as-kernel framing (cloister-1b59a2) treats every input
  # as a node in a capability lattice: studs out (provides), anti-studs
  # in (requires). The matchmaker (cli/lib/cluster/capability-matchmaker.mjs)
  # connects studs ↔ anti-studs by capability name + version, as the parser
  # reads the file. What it cannot resolve refuses the cluster: a `requires`
  # that no input provides, that several do, or that an input provides for
  # itself, and a cycle. A match is checked, and nothing is wired from it yet
  # (docs/reference/capability-lattice.md).
  #
  # Format: `cloister/<name>/v<n>` and no other (ADR-0028), e.g.
  # "cloister/mcp-tool/v1", "cloister/credential-isolation/v1",
  # "cloister/skill/v1", "cloister/data-backend/v1".
  #
  # Empty lists = no capability declarations: the input is known by its
  # ref and version, not by what it implements.

  # Capabilities this input PROVIDES (studs out), which the matchmaker
  # matches with the `requires` of the other inputs.
  provides @5 :List(Text) $Traits.doc("Capabilities this input offers, for example 'cloister/mcp-tool/v1'.");

  # Capabilities this input REQUIRES (anti-studs in). Resolver picks
  # other inputs in the cluster that `provides` the matching capability;
  # surfaces an error if no input satisfies a `requires`.
  requires @6 :List(Text) $Traits.doc("Capabilities this input needs another input to provide.");

  # ── Transport binding hints (cloister-05334b, P1 of LLO arc) ─────
  #
  # When this input resolves to an MCP server.json with
  # `_meta.art.cloister/v1.groups[]`, the resolver writes one
  # `[[generatedBackends]]` row per group into `cluster.lock.toml`.
  # `cloister cluster generate` reads those rows and adds them to the /mcp
  # route's backends in the gateway's declaration (gateway/gateway.json,
  # ADR-0090).
  #
  # The gateway reaches the input by a name for each deployment path:
  # `serviceBinding` (e.g. "LSP_MCP"), a service binding of the workerd config
  # `cloister cluster generate` renders (gateway/config.capnp), and
  # `urlBinding` (e.g. "LLO_MCP_URL"), the variable that holds its URL on
  # Cloudflare. HttpForwardBackend, below, says which is asked first. Or the
  # vault makes its requests, with the credential the input's server asks for:
  # `vaultService`, below. A generated backend that gives none of the three is
  # refused (ADR-0005, amended 2026-12-27).
  #
  # A backend cluster.toml declares under a generated row's name gives way to
  # the generated one, with a warning.
  urlBinding @7 :Text $Traits.doc("The binding that holds the input's upstream URL.");
  serviceBinding @8 :Text $Traits.doc("The workerd service binding that reaches the input, used in preference to urlBinding when set.");

  # ── Tenancy declaration (ADR-0030 §A5, cloister-0e3004) ──────────
  #
  # Where the input runs, and with which inputs (ADR-0089 §5). ADR-0030 §A5
  # frames tenancy as one more composition dimension, with a default the
  # input's server.json `_meta.art.cloister/v1.tenancy` declares and this
  # field overrides. Neither the matchmaker nor anything else reads that
  # block, so an empty field is empty.
  #
  # Append-only ordinal per ADR-0004.
  tenancy @9 :TenancySpec;

  # RETIRED @10 — was `requiresSession`, an operator override for MCP servers
  # needing the Streamable HTTP initialize/session handshake (cloister-553c39).
  #
  # The ordinal STAYS. ADR-0004: adding a field is fine under capnp's add-only
  # rules, removing or renumbering one is not. Only the NAME changed, which is
  # safe because capnp puts ordinals on the wire and names only in generated
  # code. Do not reuse @10 for anything else.
  #
  # Why it went: it restated a fact the server already publishes in its own
  # server.json, and as a fallback for an undeclared transport it GUESSED —
  # defaulting false, which skips the MCP handshake and 404s every tool on a
  # session-requiring server. resolve-inputs now derives the value from the
  # declared transport and REFUSES to resolve an input that declares none.
  # The derived value still ships on the backend rows (@4 / @7 below).
  requiresSessionRetired @10 :Bool;

  # How to REACH this input (ADR-0051). Structured components — never a
  # connection string. A `postgres://user:pass@host/db` blob fuses transport,
  # endpoint, credential and options into one opaque, ungovernable value; this
  # keeps them independently governable.
  #
  # UNSET preserves today's behavior exactly: resolve to an `mcpProxy` backend
  # via urlBinding / serviceBinding. So existing manifests parse unchanged
  # (ADR-0004 evolution rules).
  #
  # Append-only ordinal per ADR-0004.
  connection @11 :Connection;

  # WHY a mutable-tag pin is accepted for this input, when the OCI digest
  # cannot be resolved (ADR-0041). Empty = fail closed, which is the default.
  #
  # Resolution normally records `identifier@sha256:…` so an upstream re-push
  # cannot flow through. When the image is unpublished, private without
  # registry creds, or the registry is unreachable, there is no digest — and
  # writing the tag anyway yields a lockfile that LOOKS pinned while it is not.
  # That is the failure this defaults against.
  #
  # A REASON, not a boolean, for the same cause as `HarnessTarget.provenance`:
  # a bare `true` records that someone accepted a supply-chain downgrade but
  # not why, nor what has to become true before it can be removed. The next
  # reader cannot tell a considered exception from a forgotten one. State the
  # condition that lifts it.
  #
  # Append-only ordinal per ADR-0004.
  mutableTagReason @12 :Text;

  # Name of the vault service that asks this input's server for the gateway
  # (ADR-0092 §6): a row of `[[gateway.vaultProxyServices]]`, which says where
  # the server is, which secret goes to it and how it is presented. Each backend
  # the input brings names the service, as one cluster.toml declares may.
  #
  # It stands in place of `serviceBinding` and `urlBinding`, and of a uds
  # connection. The parser refuses an input that gives it and one of those, one
  # that names a service the gateway does not declare, or that names no
  # `credentialBinding`, and one that runs in a bundle of the cluster, which the
  # gateway calls by a connection.
  # Append-only ordinal per ADR-0004.
  vaultService @13 :Text $Traits.doc("The name of the vault service that makes the requests to the input's server, with the credential it asks for: a row of [[gateway.vaultProxyServices]]. It stands in place of serviceBinding and urlBinding.");
}

# ── Connection: how an input is reached (ADR-0051) ────────────────────────
#
# Transport, endpoint and credential as separate first-class fields. A future
# data-backend input adds a transport variant and a vaultSlice with no schema
# break and no connection string.
struct Connection $Traits.doc("How cloister reaches an input: the transport, and the socket a uds one dials.") {
  # Transport kind: a union of Void variants, the variant is the statement.
  #
  # `uds` is the point of this ADR: a same-host MCP server needs NO listening
  # TCP port at all, so its exposure is scoped by filesystem permissions rather
  # than by a port reachable to anything that can reach loopback. That is the
  # win — not throughput.
  transport :union {
    unset @0 :Void;   # no connection declared — mcpProxy via urlBinding
    uds   @1 :Void;   # capnp ToolCall over UDS via the companion dial
  }

  # The socket a `uds` connection dials, as a canonical absolute path: from
  # `/`, with no `.` or `..` segment. It is dialed as written. Only a `uds`
  # connection reads it, so the parser refuses it beside another transport
  # (ADR-0051 §5, cli/lib/cluster/input-connection.mjs).
  socketPath @2 :Text $Traits.doc("The socket a uds connection dials: a canonical absolute path, dialed as written. Only a uds connection takes one.");

  # Credential for this connection, ALWAYS a vault slice reference, NEVER an
  # inline secret (ADR-0010). A same-host UDS connection needs none:
  # filesystem permissions are the boundary. No transport cloister dials
  # carries a credential yet, so nothing reads it, and it is withheld
  # (ADR-0051 §5): the published cluster.toml schema leaves it out and the
  # parser refuses it, whatever its value (WITHHELD,
  # cli/lib/cluster/withheld-fields.mjs). The change that adds a transport
  # carrying a credential reads it, and takes it out of that table. An input
  # whose server asks for a credential names the vault service that sends it
  # (`InputSpec.vaultService`, ADR-0092 §6).
  vaultSlice @3 :Text $Traits.doc("Unread: a value is refused. No transport cloister dials carries a credential yet.");
}

# ── TenancySpec (ADR-0030 §A5 / cloister-0e3004) ─────────────────────────
#
# Composable tenancy declaration for an InputSpec. ADR-0030 §A5 describes
# a server.json `_meta.art.cloister/v1.tenancy` block whose values an empty
# field would inherit. Nothing reads that block yet, so an empty field is
# empty.
#
# Per ADR-0030's hybrid model: not every input gets its own process.
# An input runs in the bundle `host` names, or else in the bundle of its
# own name; an input with neither runs outside the cluster
# (ADR-0089 §5, amended 2026-12-08).

struct TenancySpec $Traits.doc("Where an input runs in the cluster, and with which inputs.") {
  # Unread, and withheld (ADR-0030 §A5, amended 2026-12-21): the published
  # cluster.toml schema leaves it out and the parser refuses it, whatever
  # its value (WITHHELD, cli/lib/cluster/withheld-fields.mjs). It named a
  # shape under ADR-0030's composition model, and a field that is read
  # declares each:
  #
  #   "co-located"  — the input shares a process with sibling inputs that
  #                   run in the same host: `host`.
  #   "external"    — the input runs in its own process / container,
  #                   reached over a connection (UDS / loopback HTTP / CF
  #                   tunnel): no `host`, and a bundle of the input's own
  #                   name, or none, outside the cluster (e.g. mache).
  #   "per-tenant"  — the input runs once per declared tenant, the
  #                   strongest isolation under ADR-0030 §D1: `perTenant`
  #                   on the bundle it runs in (ADR-0034).
  #
  # ADR-0030 §A5 would take a default from the input's server.json
  # `_meta.art.cloister/v1.tenancy.default_mode`. If that is built, it
  # decides what the block may say in the fields that are read, and mode
  # leaves WITHHELD in the change that reads it.
  mode @0 :Text $Traits.doc("Unread: a value is refused. Write host, or perTenant on the bundle the input runs in.");

  # Retired (ADR-0089 §5): it named the bundle the input runs in, and that
  # bundle need not run workerd. The ordinal is kept (ADR-0004); the parser
  # refuses a value and says to write `host`.
  workerdId @1 :Text $Traits.doc("Retired: a value is refused. Write host.");

  # Trusted-tier hint. True = input may carry hypervisor-layer
  # bindings (e.g. notme, TrustStore), and runs in a hypervisor-tier
  # host. False = tool-bundle Worker subject to ADR-0013
  # substrate-property lint (cloister-ac30e7). The tier is its host's, so
  # the parser refuses an input that says another, and true on one that runs
  # in no bundle.
  #
  # Empty cluster.toml override OR explicit false = NOT trusted tier.
  # The substrate fails closed: only explicit true grants the tier.
  trustedTier @2 :Bool;

  # Retired (ADR-0089 §5), as `workerdId` is: write `sharesHostWith`.
  sharesWorkerdWith @3 :List(Text) $Traits.doc("Retired: a value is refused. Write sharesHostWith.");

  # The bundle this input runs in (ADR-0089 §5). Empty means the bundle of
  # the input's own name, when one is declared, and otherwise none: the
  # input runs outside the cluster and is reached by a connection or a URL.
  # Nothing is read from a bundle's tier or declaration order. One function
  # reads it, for every reader: `inputHosts` (cli/lib/cluster/hosts.mjs).
  host @4 :Text $Traits.doc("The bundle this input runs in. Empty: the bundle of the input's name, if one is declared; otherwise the input runs outside the cluster.");

  # Explicit co-tenancy edges. A non-empty list asserts these inputs run
  # in the same bundle as this one; the parser refuses it when they do not.
  sharesHostWith @5 :List(Text) $Traits.doc("Inputs that run in the same bundle as this one. Each must be an input whose host is this input's host.");
}

# ── EdgeSpec: retired (ADR-0069 §4, amended 2026-12-26) ──────────────────
#
# An edge said "tenant A reaches tenant B, speaking P" (ADR-0030 §A4). A rail
# checked the label P, and nothing else read the row: no placement carried an
# edge, and no gateway was given one. What it said is a connection:
#
#   - A and B are bundles, and B declares the port that is reached;
#   - P is that port's `appProtocol`, which the connection repeats;
#   - the transport is derived from where A and B run, never declared.
#
# The parser refuses an `[[edges]]` row. The struct stays for the field's
# ordinal.
struct EdgeSpec $Traits.doc("Retired: an edge is written as a connection (ADR-0069 §4).") {
  from        @0 :Text $Traits.doc("The source tenant.");
  to          @1 :Text $Traits.doc("The target tenant.");
  appProtocol @2 :Text $Traits.doc("The label of what passed between them. A port states its own.");
  transport   @3 :Text $Traits.doc("What an edge declared as its transport. A connection's carrier is derived.");
}

# ── Route + per-kind specs ────────────────────────────────────────────────
#
# What a gateway serves, which an operator writes beside the bundles
# (ADR-0031). `cloister cluster generate` writes these rows into the gateway's
# declaration, gateway/gateway.json (ADR-0090). That declaration's schema,
# manifest/cloister.capnp, takes these structs from here, so a route and a
# backend are defined once, and a gateway reads what a cluster can declare
# (ADR-0031, amended 2026-12-30).
#
# Append-only ordinals per ADR-0004. New variants land at higher ordinal
# tags; never renumber existing tags. When in doubt re-read the schema-
# evolution rules at the top of this file.

struct Route {
  # Where the route is mounted: it answers only requests at this path or
  # beneath it, segment by segment (ADR-0002, amended 2026-12-24). What it
  # answers there is its kind's claims (src/manifest/route-claims.ts), and
  # the router gives a request to the first route in the list whose claims
  # answer it. A kind that serves where a specification or a client looks for
  # it is mounted there, and the gateway refuses that kind at any other path.
  # It refuses a route the routes before it answer in full, too.
  path @0 :Text;

  kind :union {
    # GET <path> → liveness: that the gateway is up, and nothing of its
    # peers (src/routes/health.ts).
    health              @1 :Void;

    # POST <path> → the MCP edge, JSON-RPC, which lists and calls the tools
    # of all its backends.
    mcp                 @2 :McpRouteSpec;

    # <path>/* → a service binding (Fetcher), with an optional prefix taken
    # off. Mounted at `/identity`, for the NOTME binding.
    serviceBindingProxy @3 :ServiceBindingProxySpec;

    # <path> and <path>/* → an HTTP forward to a URL, which a text binding
    # holds. Cloudflare's alone: a workerd config holds no URL, so `cloister
    # cluster generate` refuses one where it renders a config (ADR-0090 §8).
    httpProxy           @4 :HttpProxySpec;

    # GET <path> → the Interlace `.well-known` discovery doc (ADR-0007), its
    # body written at request time from the gateway's actor and policy, and
    # the capabilities of the gateway's mcp routes. Mounted at
    # `/.well-known/interlace/index.json`.
    wellKnownInterlace  @5 :Void;

    # GET <path>/:fp → selective disclosure of peer_attestations rows
    # (cloister-bdef0c; threat model §9). Mounted at `/interlace/peers`.
    # Lease-gated whenever the gate enforces (ADR-0053).
    disclosure          @6 :Void;

    # The gateway's Interlace identity under the paths OIDC, WebFinger and
    # Nostr's NIP-05 look for one, and a minimal `client_credentials` token
    # endpoint (cloister-c9922f). One route for five paths, because all five
    # derive from one identity. Mounted at `/`, which holds each of them:
    # `/.well-known/openid-configuration`, `/.well-known/jwks.json`,
    # `/.well-known/webfinger`, `/.well-known/nostr.json` and
    # `/oauth/token`.
    wellKnownIdentityBridge @7 :Void;

    # An OCI Distribution Spec (v1.1) registry (cloister-cabd57), mounted at
    # `/v2`. It answers `/v2/`, `/v2/_catalog`, `/v2/<name>/tags/list`,
    # `/v2/<name>/manifests/<ref>`, `/v2/<name>/blobs/<digest>`, and the
    # uploads beneath `/v2/<name>/blobs/uploads/`. Its blobs are BlobStore's,
    # and its tags TrustStore's (`registry_tags`). Pulls are anonymous, and a
    # push needs a lease whose scope covers `oci:write:<name>`.
    ociRegistry             @8 :Void;

    # The MCP Registry OpenAPI surface: cloister as a private MCP Registry
    # (ADR-0016, cloister-a30e40). Mounted at `/.well-known/mcp-registry`; it
    # answers `v0.1/servers` (the list) and `v0.1/servers/{name}` (one of
    # them) beneath it, and takes no write. The catalog is written from the
    # gateway's mcp routes: a server.json for each backend whose server a
    # consumer could reach itself, an mcpProxy or a leylineNet one.
    wellKnownMcpRegistry    @9 :Void;

    # Interlace 0.2.0's archival CA bundles (RECEIPTS.md §2.3, §2.7), mounted
    # at `/interlace/ca-bundle`: the list there, and one epoch's bundle at
    # `/interlace/ca-bundle/<epoch>`. A verifier fetches a retired epoch's
    # public keys and compromise notices here, to check receipts signed before
    # a key rotated. TrustStore keeps them (`actor_ca_bundle`,
    # cloister-ae713f).
    caBundle                @10 :Void;

    # A call to an upstream with a credential its caller never holds
    # (`cloister/credential-isolation/v1`, ADR-0024, cloister-8f57f0). Mounted
    # at `/vault/proxy`; it answers `/vault/proxy/<service>/<rest...>` for each
    # service `gateway.vaultProxyServices` declares. Lease-gated whenever the
    # gate enforces (ADR-0053).
    vaultProxy              @11 :VaultProxySpec;

    # Per-tenant dispatch (ADR-0030 §A2 / cloister-0f144c): a tenant's
    # requests go to that tenant's gateway, through a service binding. Each row
    # answers beneath the route's path: an SNI row every path at its host, so
    # its route is mounted at `/`, and a path-prefix row its prefix and every
    # path beneath it. The route admits nobody: the tenant's gateway checks
    # the lease, after the dispatch. A tenant nobody declared is answered the
    # gateway's one 404 (threat model §13.7.1).
    tenantDispatch          @12 :TenantDispatchSpec;
  }
}

# ── VaultProxySpec: per-route config for `vaultProxy` Route.kind ──────────
struct VaultProxySpec {
  # The name of the vault the route uses: `env.VAULT_STORE.idFromName(...)`.
  # Each name is a vault Durable Object of its own, with its own storage, rate
  # buckets and in-flight cap (ADR-0021). Empty is "router", the name every
  # gateway used before a route could give one (cloister-6f06cc). A gateway
  # has one `vaultProxy` route, and so one name: each claims `/vault/proxy`,
  # and a second is refused (`checkGateway`, src/manifest/check.ts).
  bundleIdName @0 :Text;
}

# ── TenantDispatchSpec (ADR-0030 §A2 / cloister-0f144c) ──────────────────
struct TenantDispatchSpec {
  # The routing table. A request for an SNI row's host goes to that row,
  # whichever routes come before this one (ADR-0002, amended 2026-12-26). Any
  # other this route is given goes to the first path-prefix row, in order,
  # that holds its path. One table may hold rows of both modes. Two rows for
  # one host are refused, and so is a row the rows before it answer in full
  # (ADR-0002, amended 2026-12-24).
  tenants @0 :List(TenantDispatchRow);
}

struct TenantDispatchRow {
  # The tenant's name, which no other row of the table has. A `perTenant`
  # bundle the row's binding reaches runs an instance of that name.
  name       @0 :Text;

  # How a request is matched to the row. Any other mode is refused.
  #   "sni"         — its host is `matchValue`
  #   "path-prefix" — its path is `matchValue` or beneath it, and the prefix
  #                   comes off before the request is sent on, so the tenant
  #                   sees the inner path
  mode       @1 :Text;

  # What is matched:
  #   for "sni", one hostname (e.g. "alice.cluster.example.com")
  #   for "path-prefix", a path (e.g. "/t/alice")
  matchValue @2 :Text;

  # The service binding (Fetcher) the request is sent to, by name.
  binding    @3 :Text;
}

# ── McpRouteSpec: ToolBackend dispatch layer ──────────────────────────────
struct McpRouteSpec {
  backends @0 :List(Backend);

  # The tools whose calls the gateway attests (ADR-0012, amended 2026-12-27).
  # Before it asks a tool's backend, the gateway writes a row in its peer's
  # chain that names the request, and before it answers the client, one that
  # names the answer. It keeps the bytes of both.
  attests  @1 :List(AttestedTool) $Traits.doc("The tools whose calls the gateway attests. It keeps each call's request and answer.");
}

# The gateway writes the record of what a call asked for and of what its tool
# answered, so it holds for a tool another server runs, whatever that server
# keeps. Name the tools that write. `bead_create` is not one of them: the
# gateway writes that bead itself, and its attestation with it.
struct AttestedTool $Traits.doc("A tool the gateway attests each call of: what was asked, and what was answered.") {
  # The tool's name, as the route lists it. A declaration that names a tool no
  # backend of the route can list, or names one twice, is refused.
  tool   @0 :Text $Traits.doc("The tool's name, as the route lists it.");

  # Where the tool's answer names the bead it wrote, as a JSON Pointer
  # (RFC 6901) into the tool's value: its `structuredContent`, or else the JSON
  # of its one text. The answer's row carries that id (`bead_id`), which the
  # audit finds a bead's rows by.
  beadId @1 :Text $Traits.doc("Where the tool's answer names the bead it wrote: a JSON Pointer such as '/id'. Empty when the answer names none.");
}

struct Backend {
  # Human-friendly id, must be unique within the McpRouteSpec. Error messages
  # give it, so keep it stable across minor reconfigs.
  name          @0 :Text;

  # Tool-name prefix: every tool the backend declares starts with it, and so
  # does every name an mcpProxy backend lists for its upstream's tools
  # (ADR-0006, amended 2026-12-23). Two backends that can list one name are
  # a build error, whatever their prefixes; a backend whose tools are all
  # declared handles those alone (ADR-0002, amended 2026-12-22).
  handlesPrefix @1 :Text;

  kind :union {
    # bead_*-style: stub.fetch keyed by an arg (typically `repo`).
    durableObject  @2 :DoBackend;

    # workerd Fetcher service binding (notme-bot, future internal Workers).
    serviceBinding @3 :ServiceBindingBackend;

    # A unix socket on the gateway's host, which cloister-companion opens
    # (ADR-0005, amended 2026-05-10).
    udsForward     @4 :UdsForwardBackend;

    # leyline-net, through cloister-companion (ADR-0005): the gateway sends it
    # a capnp ToolCall over HTTP, and it answers a capnp ToolResult.
    leylineNet     @5 :LeylineNetBackend;

    # MCP Proxy Server upstream (ADR-0015 Phase 1): the gateway is an MCP
    # client of it. It was `httpForward` before that ADR named it for what it
    # is in MCP's terms, and its struct keeps the older name.
    mcpProxy       @6 :HttpForwardBackend;
  }
}

# ── Backend kinds ─────────────────────────────────────────────────────────

struct DoBackend {
  # Name of the DurableObjectNamespace binding (e.g. "BEAD_STORE").
  binding @0 :Text;

  # Argument key whose value names the DO instance (e.g. "repo"): the gateway
  # calls `ns.idFromName(args[keyArg])`.
  keyArg  @1 :Text;

  # Tools this backend advertises in tools/list, which lists every backend's
  # of the route. Two of one name are a build error.
  tools   @2 :List(McpTool);
}

# An MCP server the gateway is a client of. A backend says how its server is
# reached in one of two ways: by the name each deployment path has for it
# (`serviceBinding`, `urlBinding`), or by a vault service, whose credential the
# server asks for (`vaultService`, ADR-0092).
struct HttpForwardBackend {
  # Name of the text binding that holds the upstream's URL (e.g.
  # "LLO_MCP_URL"). Cloudflare reaches the upstream by it. A workerd config
  # holds no URL (ADR-0090 §5), so workerd reaches it by `serviceBinding`,
  # which wins where both are bound.
  urlBinding @0 :Text;

  # Asserted catalog. With `dynamicTools = false` (default) this is the
  # full tools/list. With `dynamicTools = true` this is an override set: a
  # name present here keeps this schema even when the upstream lists the same
  # name, and an empty list takes every schema from the upstream.
  tools      @1 :List(McpTool);

  # When true, cloister fetches `tools/list` from the upstream at request
  # time, every page of it, and caches it for 60 seconds. Each upstream tool
  # the backend claims is listed as `${stripPrefix}${upstream_name}`, the name a
  # call of it is sent back by (ADR-0006, amended 2026-12-23 and 2026-12-31).
  dynamicTools @2 :Bool;

  # Prefix to remove from tool names before forwarding `tools/call`, and so
  # the prefix each upstream tool is listed with (ADR-0006, amended
  # 2026-12-23). An upstream that uses bare names (mache: `get_overview`) is
  # listed under this one (`"mache_"`, so `mache_get_overview`). One that
  # already prefixes its tools (LLO: `lsp_hover`) leaves it empty.
  stripPrefix @3 :Text;

  # When true, cloister speaks MCP Streamable HTTP with a session: POST
  # `initialize` first, capture the `Mcp-Session-Id` response header, and send
  # it on every later `tools/list` and `tools/call`. An upstream that keeps
  # sessions, as mache and rosary do, refuses a request that names none. Leave
  # it false for a stateless one (the LLO daemon).
  requiresSession @4 :Bool;

  # Retired (ADR-0015, amended 2026-12-23). It held the protocol mode as
  # text, and the proxy read every text but "next" and "auto" as "current",
  # so a mode it does not implement, a misspelt one among them, ran the
  # 2025-11-25 lifecycle without a word. The mode is `protocolMode @8`, a
  # `ProtocolMode`, which holds the modes the proxy implements and no other.
  #
  # The ordinal STAYS (ADR-0004), under a new name: `protocolMode @8` took
  # the old one, so a file written before the change still names the mode as it
  # did. Do not reuse @5 for anything else.
  protocolModeRetired @5 :Text $Traits.doc("Retired: a value is refused. The mode is protocolMode.");

  # Name of a workerd service binding (Fetcher) that reaches the upstream
  # (e.g. "MACHE_MCP"). When it is non-empty and bound, the gateway calls
  # `env[serviceBinding].fetch(...)` in place of a fetch of `urlBinding`'s
  # URL. The rendered config declares the binding, and the external service it
  # points at, from the connection or the input of that name (ADR-0075 §14,
  # §17). So the request goes to that one service, and not through the
  # Worker's own way out, which would have to admit a private address.
  # Cloudflare has no external services, and takes `urlBinding`.
  serviceBinding @6 :Text;

  # Explicit list of the upstream tools this backend lists, by the names the
  # upstream lists them under. When non-empty, the backend lists just these,
  # each as `${stripPrefix}${name}`, which must start with `handlesPrefix`.
  # When empty (default), it lists each upstream tool whose listed name starts
  # with `handlesPrefix`, and the build refuses one whose `handlesPrefix` is
  # empty too. Only a backend with `dynamicTools` claims (ADR-0006, amended
  # 2026-12-23).
  #
  # Operators rarely write it: the resolver fills it in from a server.json's
  # `_meta.art.cloister/v1.groups[].upstreamNames`, so that one upstream can
  # be split over several backends (cloister-8ede3f).
  claims @7 :List(Text);

  # Which revision of MCP the gateway speaks to the upstream (ADR-0015
  # Phase 2, amended 2026-12-23). A file that leaves it out has the
  # default, `current`, capnp's first enumerant, and one that names a mode
  # `ProtocolMode` does not hold is refused where it is read.
  protocolMode @8 :ProtocolMode $Traits.doc("Which MCP revision the gateway speaks to the upstream: 'current' (2025-11-25), 'next' (2026-07-28, sessionless) or 'auto'.");

  # Name of the vault service that asks the upstream for the backend
  # (ADR-0092): a row of `[[gateway.vaultProxyServices]]`, which says where the
  # upstream is, which secret goes to it, how it is presented and how often
  # each caller may call. The vault makes each of the backend's requests, at
  # the service's `upstreamBaseUrl` as it is declared, so neither the backend
  # nor its caller ever holds the credential. Naming the service admits the
  # backend to it, and no peer: `defaultAllowedSubs` says which peers may use it
  # by the vault's own route.
  #
  # It stands in place of `serviceBinding` and `urlBinding`, on both deployment
  # paths. A backend that gives it and either of them is refused, and so is one
  # that names a service the gateway does not declare, or one that names no
  # `credentialBinding`.
  # Append-only ordinal per ADR-0004.
  vaultService @9 :Text $Traits.doc("The name of the vault service that makes the backend's requests, with the credential its server asks for: a row of [[gateway.vaultProxyServices]]. It stands in place of serviceBinding and urlBinding.");
}

enum ProtocolMode $Traits.doc("Which MCP revision the gateway speaks to an mcpProxy upstream.") {
  # MCP 2025-11-25: `initialize`, then `notifications/initialized`, and the
  # captured `Mcp-Session-Id` on every later request when the backend
  # requires a session.
  current @0;
  # MCP 2026-07-28, sessionless: every request carries the
  # `MCP-Protocol-Version` header and a `_meta` block with `clientInfo`,
  # `clientCapabilities` and `protocolVersion`; the catalog is read through
  # `server/discover`, not `initialize`. No `Mcp-Session-Id`, and no
  # `notifications/initialized`.
  next @1;
  # `next` first, and `current` once the upstream refuses `server/discover`
  # or a call, for as long as the gateway runs. A refusal that only a server
  # of `next`'s revision gives is no sign of an older one (ADR-0015, amended
  # 2026-12-26).
  auto @2;
}

struct ServiceBindingBackend {
  # Name of the Fetcher binding.
  binding @0 :Text;

  tools   @1 :List(McpTool);
}

struct UdsForwardBackend {
  # Path of the unix socket the upstream listens on (e.g.
  # "/run/cloister-uds/mache.sock"). A Worker cannot open one a request
  # names, so the gateway POSTs a capnp ToolCall to cloister-companion (the
  # one the two bindings below name) with two HTTP headers:
  #   X-Cloister-Transport: uds
  #   X-Cloister-Socket-Path: <socketPath>
  # The companion opens the socket and hands the bytes on (ADR-0005, amended
  # 2026-05-10, cloister-46fc1a).
  socketPath @0 :Text;

  tools      @1 :List(McpTool);

  # The companion its calls go through, by one name for each deployment path,
  # as an mcpProxy backend names its upstream: `serviceBinding` there is
  # `companionBinding` here, and `urlBinding` is `companionUrlBinding`. A
  # backend gives at least one (ADR-0005, amended 2026-12-27).
  companionBinding    @2 :Text $Traits.doc("The service binding workerd reaches the companion through: the env row the gateway's host binds to its connection to it.");
  companionUrlBinding @3 :Text $Traits.doc("The variable that holds the companion's HTTP URL on Cloudflare.");
}

# The wire between the gateway and the companion is wire/cloister.capnp
# (ADR-0005; cloister-5183bc).
struct LeylineNetBackend {
  # Name of the text-var binding holding cloister-companion's HTTP URL.
  companionUrlBinding @0 :Text $Traits.doc("The variable that holds the companion's HTTP URL on Cloudflare.");

  # Logical id the companion uses to route to the actual upstream. The
  # companion's own configuration maps it to a transport.
  upstreamId          @1 :Text;

  tools               @2 :List(McpTool);

  # As UdsForwardBackend's.
  companionBinding    @3 :Text $Traits.doc("The service binding workerd reaches the companion through: the env row the gateway's host binds to its connection to it.");
}

# ── Non-MCP routes ────────────────────────────────────────────────────────

struct ServiceBindingProxySpec {
  # Name of the Fetcher binding (e.g. "NOTME").
  binding      @0 :Text;

  # Retired (ADR-0075 §18). It named the host of the upstream URL, which the
  # route wrote as a literal and never read from here; a request through the
  # binding now names the authority the gateway's host dials. The ordinal
  # stays (ADR-0004), and the gateway's declaration reader refuses a value.
  upstreamHost @1 :Text $Traits.doc("Retired: a value is refused. A request through the binding names the authority the gateway's host dials.");

  # What comes off a request's path before it is forwarded, in whole segments:
  # this route's path, one above it, or nothing (empty). Any other is refused
  # (ADR-0002, amended 2026-12-25).
  stripPrefix  @2 :Text;
}

struct HttpProxySpec {
  # Name of the text-var binding holding the upstream URL, which Cloudflare
  # binds. A workerd config holds no URL (ADR-0090 §5), so `cloister cluster
  # generate` refuses this route where it renders one; `serviceBindingProxy`
  # reaches a peer there.
  # A request's path and query go beneath the URL, so it is http or https with
  # no username, password, query or fragment (ADR-0002, amended 2026-12-25).
  urlBinding  @0 :Text;

  # What comes off a request's path before it is forwarded, in whole segments:
  # this route's path, one above it, or nothing (empty). Any other is refused
  # (ADR-0002, amended 2026-12-25).
  stripPrefix @1 :Text;
}

# ── MCP tool descriptor ───────────────────────────────────────────────────

struct McpTool {
  name            @0 :Text;
  description     @1 :Text;

  # JSON Schema for the tool's input, as the JSON text MCP sends: capnp has no
  # type for a JSON Schema. The gateway parses it once, when it starts. Leave
  # it empty for a tool whose schema the gateway's code registers
  # (src/tool-schemas/).
  inputSchemaJson @2 :Text;
}

# ── Gateway-level surface (ADR-0031) ──────────────────────────────────────
#
# What an operator says of the gateway: the declaration's own identity
# (metadata), its Interlace identity (actor) and policy, and the services its
# vault proxy serves. Those four go into the gateway's declaration
# (gateway/gateway.json), by the structs below (ADR-0031, amended
# 2026-12-30). Its harness targets and skills are read by `cloister run`, and
# the gateway is not given them.
#
# Append-only ordinals per ADR-0004. New optional fields land at higher
# ordinals; never renumber. A Gateway value whose metadata, actor, policy
# and vaultProxyServices set nothing, as a cluster.toml with no [gateway] has
# it, takes the default identity and policy, and one that sets any is taken as
# it is written, with no merge (`gatewayValue`, cli/lib/cluster/emit-gateway.mjs).

struct Gateway {
  # Logical manifest name + version. Distinct from `cluster.metadata`:
  # cluster.metadata.name is the deployment identity ("art-default",
  # surfaced in container labels); gateway.metadata.name is the identity of
  # the gateway's declaration ("cloister-art", "cloister-agent-cluster"). Per
  # ADR-0004 + ADR-0009.
  metadata @0 :GatewayMetadata;

  # Interlace actor identity (ADR-0007). With no fingerprint, here or in
  # INTERLACE_ACTOR_FP, the gateway publishes no actor.
  actor    @1 :Actor;

  # Interlace policy (ADR-0007) — peers learn the actor's requirements
  # before initiating. Cert lifetime + interlock + min-algorithm.
  policy   @2 :InterlacePolicy;

  # `cloister/credential-isolation/v1` service registry (ADR-0024,
  # cloister-8f57f0): what the `vaultProxy` route serves. Empty list = no
  # services declared, and every `/vault/proxy/*` request is refused.
  #
  # Append-only ordinal per ADR-0004.
  vaultProxyServices @3 :List(VaultProxyService);

  # Harness profiles (cloister-742e19, ADR-0057). A harness is a lattice
  # PARTICIPANT, not a target the substrate special-cases: Claude Code and
  # Codex are two rows here, and adding a third is an operator writing TOML,
  # never an edit to the launcher (cli/lib/harness/launch.mjs).
  #
  # Declared here rather than in a script for the same reason as
  # vaultProxyServices above — `cluster.toml` is the operator source of truth.
  # Each entry's `service` names a vaultProxyServices entry, which the parser
  # holds. Empty list = no harness declared: `cloister run` starts none, and
  # says so.
  #
  # Append-only ordinal per ADR-0004.
  harnessTargets @4 :List(HarnessTarget);

  # Skills admitted to the trust boundary, per ADR-0061.
  #
  # A skill is DECLARED and DIGEST-VERIFIED before a run mints anything —
  # deliberately the same shape as adding an input (ADR-0026), because it is the
  # same kind of act: admitting third-party content to a trust boundary.
  #
  # Confinement already bounds how much damage a skill can do; this answers the
  # different question of WHICH skills ran. Undeclared content in the skills
  # directory is reported rather than silently honoured.
  skills @5 :List(SkillDeclaration);
}

struct HarnessTarget {
  # What `cloister run --harness <name>` selects it by.
  name @0 :Text;

  # Vault service this harness authenticates through. MUST match a
  # `VaultProxyService.name`; the injection strategy and upstream come from
  # THAT declaration, so they are never restated here and cannot disagree.
  service @1 :Text;

  # Absolute path to the harness executable — the SAME concept as
  # `ExternalBundle.entryPoint`, not a bare command name. Confined execution
  # execs by path with no `$PATH` lookup inside the sandbox, so a bare name
  # would have to be resolved at runtime (that resolution is where
  # `claude: command not found` came from). Empty ⇒ resolve `name` on `$PATH`
  # at launch, which is the convenience path and NOT available under
  # confinement.
  entryPoint @2 :Text;

  # Env var the operator sets to supply an API key (custody mode). A run gives
  # the key to the gateway under its service's `credentialBinding`, and it is
  # injected inside the vault DO; it never enters the harness environment.
  apiKeyEnv @3 :Text;

  # Env var the harness reads to find the vault proxy.
  baseUrlEnv @4 :Text;

  # Env vars the harness reads a credential from, beside `apiKeyEnv`, which is
  # one whether or not it is listed here. A key the harness held would let it
  # bypass the proxy by calling the provider directly. A confined harness's
  # environment holds only what its run's policy names, and the policy names
  # none of these: a declaration that would keep or set one is refused
  # (ADR-0064, amended 2026-12-22).
  #
  # UNCONDITIONAL. Nothing here is given to the harness in any mode, which is
  # why the subscription token below could not live in this list: audit mode
  # REQUIRES that variable in the harness env. See `subscriptionTokenEnv`.
  stripEnv @5 :List(Text);

  # Env var carrying a SUBSCRIPTION credential — one the harness authenticates
  # with directly, rather than one cloister vaults on its behalf. Per ADR-0064.
  #
  # Distinct from `apiKeyEnv`, and the distinction is the whole field. A key in
  # `apiKeyEnv` is vaulted and injected at the proxy, so the harness never holds
  # it. A subscription token CANNOT be vaulted — there is nothing for cloister to
  # inject, because the credential IS the caller's own identity. Audit mode
  # exists for exactly that case.
  #
  # WITHHELD in custody: the harness already has a vaulted key, and this would
  # let it reach the provider on a second, unreceipted path.
  # KEPT in audit: it is the only credential the run has.
  #
  # That conditionality is why this is a field rather than another `stripEnv`
  # entry — a flat list asks "which target", and the question is "which mode".
  # `CLAUDE_CODE_OAUTH_TOKEN` shipped in neither list for a year as a result.
  #
  # Empty means the target has no subscription lane, which is the honest state
  # for a custody-only target like codex.
  subscriptionTokenEnv @11 :Text;

  # Env var the harness reads to move its state directory. A confined harness
  # is never given it, so it keeps its state in `stateDir`, which the run
  # grants and whose skills it verifies, and a run refuses when the operator's
  # environment sets it (ADR-0061, amended 2026-12-22).
  stateDirEnv @6 :Text;

  # State directory relative to $HOME; granted rw under confinement.
  stateDir @7 :Text;

  # Supported auth modes, at least one. "custody" vaults an API key and
  # injects it. "audit" forwards the harness's own OAuth and receipts the
  # call — only meaningful where the provider sells a subscription that
  # vaulting a key would silently bypass. A run takes only a mode its target
  # declares, so an unsupported `--audit` is a named refusal rather than a
  # quiet downgrade that moves billing, and a key held for a target that
  # declares audit alone is not vaulted (ADR-0040, amended 2026-12-22).
  authModes @8 :List(Text);

  # The binary's NAME, when it differs from the selector above. Per ADR-0060.
  #
  # `name` is what you type after `--harness`; this is what to look for on
  # `$PATH`. They coincide for `codex` and do NOT for Claude Code — the product
  # is `claude-code`, the executable is `claude` — so falling back to `name`
  # looked for a binary that has never existed, and `cloister run --harness
  # claude-code` failed on a machine with Claude Code installed.
  #
  # Distinct from `entryPoint`, which is an ABSOLUTE path for a pinned
  # deployment. `entryPoint` answers WHERE; this answers WHAT IT IS CALLED.
  # Resolution order: --harness-bin, entryPoint, executable, name.
  #
  # Empty ⇒ use `name`, which stays correct wherever the two coincide.
  executable @10 :Text;

  # WHO OWNS these facts — the URL of the project that decides them.
  # Required, and always a concrete owner. Examples:
  #
  #   "https://github.com/openai/codex"              third-party: cloister is
  #                                                  TRANSCRIBING, and this row
  #                                                  goes stale when codex
  #                                                  changes.
  #   "https://github.com/agentic-research/cloister" cloister's own decision.
  #   "https://github.com/agentic-research/mache"    a first-party project that
  #                                                  publishes its own
  #                                                  server.json — prefer
  #                                                  DERIVING over copying.
  #
  # Deliberately NOT a category label ("first-party" / "vendored") and
  # deliberately NOT empty-means-something. Both are silent buckets: a category
  # word tells you which bin a row is in but not who to ask, and an empty
  # string is indistinguishable from a row nobody filled in — absence carrying
  # meaning is the exact defect that let a `sha256:` prefix sit on BLAKE3 bytes
  # and let thirteen files cite a schema path that never existed. Naming the
  # owner answers "who do I ask when this is wrong?" directly, and whether it
  # is first- or third-party is then readable from the org rather than asserted
  # separately (two statements of one fact, which is the other defect).
  #
  # Why this matters here specifically: every other declaration in this file is
  # a fact cloister legitimately owns — topology, bindings, pins, tiers. A
  # harness row is not. `codex` reads OPENAI_API_KEY and keeps state in
  # ~/.codex because CODEX says so, and it will never publish an
  # `art.cloister/v1` block saying so. A reader must be able to tell a decision
  # from a transcription. (ADR-0057 property A, third open question.)
  #
  # Append-only ordinal per ADR-0004.
  provenance @9 :Text;
}

# A service the vault proxy sends a call to with a credential its caller never
# holds. What it means is the specification's, ley-line-open's
# leyline-schema-spec/credential-isolation/v1/.
struct VaultProxyService {
  # Logical service name — matches `/vault/proxy/<name>/<rest>`. Two services
  # of one name are refused.
  #
  # A request names the service by it, so what it may be is one rule
  # (`serviceNameRefusal`, vault/src/vault.ts), the one the route reads a
  # request's path by. `cloister cluster generate` refuses any other, and so
  # does the gateway when it starts (ADR-0082, amended 2026-12-28).
  name @0 :Text $Traits.doc("The service's name, as the path of a request for it gives it: 1 to 63 lower-case letters, digits, dots, underscores and hyphens, the first a letter or a digit.");

  # Upstream base URL; the route appends `<rest>` from the inbound path.
  #
  # A credential is sent to it, so what it may be is one rule
  # (`upstreamBaseRefusal`, vault/src/inject.ts): https, no username or
  # password, no query or fragment, and written as a URL parser writes it,
  # so that the base a credential was stored for and the base declared here
  # are compared as text. `cloister cluster generate` refuses any other, and
  # so does the gateway when it starts. The rule reads no address: where a
  # request may go is the gateway's way out (ADR-0082, amended 2026-12-20).
  upstreamBaseUrl @1 :Text $Traits.doc("The upstream's base URL, to which the request's path is appended: an https:// URL with no username, password, query or fragment, in the form a URL parser writes it.");

  # Glob list of `peerFp` values authorized to use this service by the vault's
  # own route, matched by the vault's own matcher (`checkAccess`,
  # vault/src/vault.ts). Empty list = deny-all, so an operator opts each caller
  # in. A backend that names the service (`vaultService`) is admitted by that,
  # and opts no peer in (ADR-0092).
  defaultAllowedSubs @2 :List(Text);

  # Per-(peerFp, service) bucket capacity in calls/minute, applied by the
  # vault (`declaredRate`, vault/src/rate-bucket.ts). 0 = unlimited (NOT
  # recommended). A request of a backend that names the service counts for the
  # peer whose own request causes it, and a listing of the server's tools,
  # which may take several, for the backend (ADR-0092 §4).
  rateLimitPerMinute @3 :UInt32;

  # The binding that holds the service's credential, a secret the deployment
  # gives the gateway (ADR-0058, amended 2026-12-29). Where a bundle runs the
  # gateway, it is that bundle's env row of this name, which names a secret
  # its placement sets from its own store (ADR-0074 §4). On Cloudflare it is
  # the secret `wrangler secret put` gives the Worker under this name.
  #
  # The vault reads it at each call, for a caller `defaultAllowedSubs` names or
  # a backend that names the service, and sends it to `upstreamBaseUrl` as
  # `injection` says. So it is a binding of its own: the name of a secret the
  # gateway reads for itself is refused (`SECRET_BINDINGS`, src/core-env.ts).
  # The value is never written here: `cloister cluster generate` refuses an
  # env row that writes one as a literal.
  #
  # Empty: the vault looks for a credential it stored for the caller, which
  # nothing stores yet, so each call is refused.
  # Append-only ordinal per ADR-0004.
  credentialBinding @9 :Text $Traits.doc("The name of the binding that holds the service's credential: an env row of the bundle that runs the gateway, which names a secret, or a secret of the Worker on Cloudflare. Empty means the service has none, and its calls are refused.");

  # Where the credential goes in the request the vault sends
  # (vault/src/inject.ts). The specification holds the list: another strategy
  # is an extension of it.
  injection :union {
    # `Authorization: Bearer <credential>`, as OpenAI takes one.
    authorizationBearer @4 :Void;

    # `Authorization: Basic base64(<username>:<credential>)`. The username is
    # the one stored with the credential, or else the service's `name`.
    authorizationBasic  @5 :Void;

    # The credential as it is, in the header it names, as Anthropic takes one
    # in `x-api-key`.
    headerNamed         @6 :HeaderNamedSpec;

    # The credential, URL-encoded, in the query parameter it names.
    queryParam          @7 :QueryParamSpec;

    # The credential in the JSON body, at a dotted path (e.g.
    # `auth.client_secret`). The vault reads the body whole to set it, so the
    # body is not streamed, and a GET or a HEAD, which has none, is refused.
    bodyField           @8 :BodyFieldSpec;

    # An audit passthrough (ADR-0040, amended 2026-07-07) is no member yet: it
    # sends on the caller's own credential and injects none, and records the
    # call. A run in audit names the service it is for, in DEV_RUN_SERVICE,
    # which only dev mode reads. A cluster that is to declare one waits on that
    # ADR's follow-up, which adds it here at the next ordinal free.
  }
}

struct HeaderNamedSpec { name @0 :Text; }
struct QueryParamSpec  { name @0 :Text; }
struct BodyFieldSpec   { path @0 :Text; }

# A skill admitted to the trust boundary (ADR-0061).
#
# NOTE the property this does NOT provide: the skills directory stays WRITABLE,
# because nono's grants are a union rather than an intersection — a narrower
# read grant does not constrain a broader rw parent, and `deny` is a full deny
# rather than a write-deny, so a read-only subtree inside a writable tree is not
# expressible. Verification therefore happens at LOAD: a substituted skill fails
# the next run, it is not blocked mid-run. Measured, not assumed; see ADR-0061.
struct SkillDeclaration {
  # Directory name under the harness's skills directory.
  name @0 :Text;

  # Expected digest of the skill's contents, `sha256:<hex>`, over a canonical
  # walk of the directory (sorted relative paths, each path then its bytes).
  # Empty ⇒ DECLARED BUT UNPINNED: the skill is admitted and its digest is
  # reported so an operator can pin it, but nothing is enforced. Deliberately
  # not silent — an unpinned skill says so on every run.
  digest @1 :Text;
}

struct GatewayMetadata {
  # e.g. "cloister-art", "cloister-agent-cluster". Distinct from
  # cluster.metadata.name (the deployment identity).
  name    @0 :Text;
  # Semver of the gateway's declaration, not cloister's own: its operator
  # bumps it when what it declares changes.
  version @1 :Text;

  # The `_meta` extension namespace this deployment publishes under —
  # e.g. "art.cloister/v1". Declared here so consumers do not carry it as a
  # constant.
  #
  # It already appears in three places that must agree: the key cloister emits
  # into its MCP Registry `_meta` envelope (`metaKey`,
  # src/routes/well-known-mcp-registry.ts), the key downstream projects write in
  # their own server.json `_meta` (canonical-hours, mache), and the key external
  # readers match on. A cross-repo graph generator currently hardcodes
  # "art.cloister/v1 -> cloister" precisely because nothing machine-readable
  # states it — an asserted edge resting on a constant in the reader.
  #
  # Empty ⇒ the runtime default. Per ADR-0057: the fact is authored once, at the
  # deployment that owns it, and read everywhere else.
  #
  # Append-only ordinal per ADR-0004.
  metaNamespace @2 :Text;
}

# Interlace actor identity (ADR-0007): the master public key the binding
# `pubkeyBinding` names holds, and its fingerprint, which the discovery index
# and the identity bridge publish.
struct Actor {
  # "sha256:" and the 64 lowercase hex digits of the SHA-256 of the actor's
  # master public key; the gateway refuses any other text (ADR-0007, amended
  # 2026-12-24). Empty, the gateway takes the fingerprint INTERLACE_ACTOR_FP
  # gives, and with neither it publishes no actor.
  fingerprint     @0 :Text;

  # The master key's signature algorithm: ed25519 unless declared, and the
  # gateway refuses any other, since each page that publishes the key writes an
  # Ed25519 key (ADR-0007, amended 2026-12-24).
  algorithm       @1 :Text = "ed25519";

  # Name of the binding that holds the master public key (e.g.
  # "INTERLACE_MASTER_PUBKEY"): its 32 bytes, in base64 or base64url. The key
  # never appears here. The gateway publishes it only as the key `fingerprint`
  # names: with another key bound, the discovery index and the identity bridge
  # answer 503 (ADR-0007, amended 2026-12-24).
  #
  # The identity bridge publishes this key in `nostr.json`. Its JWKS
  # publishes it only when no delegated signer is bound: with `NOTME_JWT`
  # bound, JWKS asks notme for the key `/oauth/token` is signed with
  # (`JwtSigner.issuerPublicKey`) and publishes that instead.
  #
  # ⚠ A DELEGATED JWT SIGNER MUST NOT SHARE THE MASTER KEY. If the master is
  # ever a key some other party can be asked to sign arbitrary bytes
  # with, that is an authentication bypass rather than a forgery oracle:
  # notme's own access tokens (typ "at+jwt", iss "https://auth.notme.bot")
  # are signed with the master, and `verifyAccessToken`'s issuer check is
  # optional and unchecked by default — deliberately, so the SDK works
  # against self-hosted deployments — so most verifiers never notice an
  # impersonated issuer. Per notme PR #62 / cloister-5f7e5c.
  #
  # Key separation is the load-bearing control, not the claim checks: the
  # delegated signature must not verify under the master public key, and
  # that holds even if every claim check were deleted.
  #
  # The receipts fix of notme's ADR-014 does NOT transfer here. Receipts were
  # safe on a shared key because the Interlace spec pins eight fields, so a
  # signer can validate → re-encode → compare and the signable set is closed. A
  # JWT payload has no schema; arbitrary claims ARE the useful surface, so there
  # is nothing to canonicalize and nothing left worth having.
  #
  # So this binding never holds the delegated signer's key. The JWKS asks the
  # signer for that one, and names either key by the actor's fingerprint, its
  # `kid`.
  pubkeyBinding   @2 :Text;

  # Where this actor publishes its bilateral attestation chains, which the
  # discovery index gives: the URL of a git repo, an IPFS pin, etc. Empty ⇒
  # only the gateway's own store (TrustStore's `peer_attestations`, ADR-0012),
  # which the `disclosure` route reads.
  attestationRepo @3 :Text;

  # Optional CF Tunnel hostname or other off-platform endpoint, which the
  # discovery index gives. Empty ⇒ the actor is reached at its gateway's
  # public face alone.
  tunnelEndpoint  @4 :Text;
}

# What the actor asks of a peer. The discovery index publishes it, so a peer
# learns it before it initiates (ADR-0007).
struct InterlacePolicy {
  # Maximum lifetime (seconds) for ephemeral certs the actor will accept:
  # 300 (5 min) unless declared. No Interlace spec states a default, so this
  # schema does, once: each reader fills a field a file leaves out from it
  # (ADR-0031, amended 2026-12-23). Lower values tighten the blast radius of
  # cert compromise. The lease check refuses a certificate whose window,
  # not_after - not_before, spans more (ADR-0007, amended 2026-12-23).
  maxCertLifetimeSeconds @0 :UInt32 = 300;
  # Whether peer interactions must carry interlock peer-refs
  # (Interlace §6.2). True ⇒ first-class bilateral chain; false ⇒
  # leases-only relationship. The gateway refuses true: the lease envelope
  # (interlace-spec 0.1.0 §3.1) carries no peer-ref for its lease check to
  # require (ADR-0007, amended 2026-12-23).
  requireInterlock       @1 :Bool;
  # Minimum signature algorithm the actor will accept on incoming certs:
  # ed25519 unless declared. One stricter than the actor's own `algorithm`
  # (an actor that signs with ed25519 and accepts only ml-dsa-44 from peers)
  # waits for a lease check that verifies it: the check verifies Ed25519
  # certificates alone, so the gateway refuses any other value (ADR-0007,
  # amended 2026-12-23).
  minAlgorithm           @2 :Text = "ed25519";
}

# ── GeneratedBackend: one [[generatedBackends]] row in cluster.lock.toml ───
#
# Declared here so the row shape is DERIVED rather than hand-maintained
# (cloister-71a9f4 / cloister-11cd61). schema-bridge emits a strict
# `GeneratedBackendSchema` for this struct, and `cloister cluster generate`
# validates each row against it (`lockedGeneratedBackends`,
# cli/lib/cluster/emit-gateway.mjs) — so an unknown key or a wrong-typed
# value fails generation without anyone maintaining a parallel field table
# in JavaScript.
#
# The history this replaces: every field was read as
# `typeof x === "string" ? x : ""`, which cannot distinguish absent from
# wrong-typed from deliberately-empty — `stripPrefix = ""` is a real value in
# all 15 shipped rows. A typo'd key produced output byte-identical to a
# legitimate empty one, and the build exited 0 with a backend matching
# nothing.
#
# This struct is NOT reachable from `Cluster`: the lockfile is a separate
# artifact (resolve-inputs.mjs writes it; emit-gateway.mjs reads it).
# schema-bridge emits a schema per struct regardless of reachability, which
# is what makes a standalone declaration work.
#
# `dynamicTools` defaults TRUE. The declaration is the only statement of that
# default — schema-bridge honours capnp's native `= value` as of
# ley-line-open f72fca, so nothing restates it in JS.
struct GeneratedBackend {
  # Backend name. Required — a row without one fails generation.
  name            @0 :Text;
  # Which [inputs.*] produced this row. Read by emit-gateway.mjs to report
  # cross-input name collisions and to build the qualified name.
  input           @1 :Text;
  # Advertised tool-name prefix this backend handles.
  handlesPrefix   @2 :Text;
  # Removed from a call's tool name before it is sent upstream, and so added
  # to each upstream name the backend lists (cloister-2d987e; ADR-0006,
  # amended 2026-12-23).
  stripPrefix     @3 :Text;
  # Env binding carrying the upstream MCP URL.
  urlBinding      @4 :Text;
  # Service binding, when the backend is wired in-process.
  serviceBinding  @5 :Text;
  # Whether the backend advertises tools dynamically.
  dynamicTools    @6 :Bool = true;
  # Whether the upstream requires a session id on each call.
  requiresSession @7 :Bool;
  # The upstream tool names this backend claims, as the upstream lists them.
  claims          @8 :List(Text);
  # The backend the row is (ADR-0051 §3). An input whose connection is a
  # unix socket writes udsForward, with the socket; every other input's row
  # writes none and is mcpProxy, reached by urlBinding or serviceBinding, or
  # through vaultService. Neither kind's row writes the other's fields
  # (`lockProblems`, cli/lib/oci-artifact.mjs).
  kind            @9 :GeneratedBackendKind;
  # A udsForward row's socket: the input's connection.socketPath, a
  # canonical absolute path (ADR-0051 §5, §6).
  socketPath      @10 :Text;
  # The vault service that makes the backend's requests, which the input names
  # (ADR-0092 §6). A row that has one writes neither binding.
  vaultService    @11 :Text;
}

enum GeneratedBackendKind {
  mcpProxy   @0;
  udsForward @1;
}

# ── ClusterLock: cluster.lock.toml ──────────────────────────────────────────
#
# What a cluster.toml resolves to: each input's server.json by digest, the
# backends those documents declare, each image a bundle runs by digest, and
# each rootfs the microVM placement imports from an image (ADR-0026,
# ADR-0083). `cluster resolve`, `cloister add` and `runtime import` write
# it, and an operator writes a local build's row. Every command reads it
# through `readLock` (cli/lib/cluster/lockfile.mjs), by these structs: a key
# one does not define, or a value of another type, is refused at its path
# (ADR-0083, amended 2026-12-22). One that acts on cluster.toml too holds the
# lock to it (`clusterLock`, cli/lib/cluster/cluster-lock.mjs), and refuses
# one another cluster.toml resolves to (ADR-0026, amended 2026-12-27).
#
# Like GeneratedBackend, no struct here is reachable from Cluster. A field's
# name is its key in the file. capnp names a field in camelCase, so v1's
# `generated_backends` and `fetched_from` are read by these names, and its
# `_comment` is a comment above the tables (`lockText`).
#
# The structs are the lock's shape. The schema reads a lock as capnp reads
# one: a field the lock leaves out has its default, and a table it leaves
# out is a struct capnp has not set (`capnpShape`,
# cli/lib/cluster/toml-shape.mjs). A reader reads the rows the lock writes,
# never a default: an input whose server.json names no image writes no
# `oci`, and a pin that records a digest writes no `unresolved`.
struct ClusterLock $Traits.doc("cluster.lock.toml: what a cluster.toml resolves to, by digest.") {
  schema            @0 :Text $Traits.doc("The lock's format: cloister/lockfile/v2.");
  cluster           @1 :Text $Traits.doc("The name of the cluster the lock was written for.");
  version           @2 :Text $Traits.doc("That cluster's version.");
  inputs            @3 :List(LockedInputEntry) $Traits.map $Traits.doc("Each input cluster.toml declares, resolved, by its name.");
  generatedBackends @4 :List(GeneratedBackend) $Traits.doc("The backends the inputs' server.json documents declare.");
  images            @5 :List(OperatorImagePin) $Traits.doc("Each operator image that names a registry or writes a digest, pinned.");
  localBuilds       @6 :List(OperatorImagePin) $Traits.doc("Each local build, at the digest of the build to run.");
}

struct LockedInputEntry {
  key   @0 :Text;
  value @1 :LockedInput;
}

struct LockedInput $Traits.doc("An input, resolved: [inputs.<name>].") {
  ref         @0 :Text $Traits.doc("The input's ref, as cluster.toml declares it.");
  resolved    @1 :Text $Traits.doc("The version its server.json states.");
  sha256      @2 :Text $Traits.doc("The sha256 digest of the server.json fetched.");
  fetchedFrom @3 :Text $Traits.doc("The URL or path the server.json was fetched from.");
  signer      @4 :Text $Traits.doc("Who signed the server.json; empty until inputs are signed (ADR-0026).");
  bytes       @5 :UInt64 $Traits.doc("The server.json's size in bytes.");
  oci         @6 :ImagePin $Traits.doc("The image the server.json names, when it names one.");
  ociBundles  @7 :List(BundleImagePin) $Traits.doc("The image of each bundle the server.json says runs one of its images.");
}

# A pin with no digest says why (`unresolved`): only an input's image that its
# operator accepts by a mutable tag has none (`mutableTagReason`, ADR-0041).
struct ImagePin $Traits.doc("An input's image: [inputs.<name>.oci].") {
  identifier       @0 :Text $Traits.doc("The image's name, with no tag or digest.");
  version          @1 :Text $Traits.doc("The image's tag, when it has one.");
  digest           @2 :Text $Traits.doc("The image's sha256 digest.");
  unresolved       @3 :UnresolvedReason $Traits.doc("Why the pin records no digest.");
  unresolvedDetail @4 :Text $Traits.doc("What the registry answered, when it answered.");
  rootfs           @5 :List(RootfsRow) $Traits.doc("The rootfs imported from the image, one row per platform.");
}

struct BundleImagePin $Traits.doc("The image a producer says a bundle runs: [[inputs.<name>.ociBundles]].") {
  bundle            @0 :Text $Traits.doc("The bundle that runs the image.");
  identifier        @1 :Text $Traits.doc("The image's name, with no tag or digest.");
  version           @2 :Text $Traits.doc("The image's tag, when it has one.");
  digest            @3 :Text $Traits.doc("The image's sha256 digest.");
  unresolved        @4 :UnresolvedReason $Traits.doc("Why the pin records no digest.");
  unresolvedDetail  @5 :Text $Traits.doc("What the registry answered, when it answered.");
  rootfs            @6 :List(RootfsRow) $Traits.doc("The rootfs imported from the image, one row per platform.");
  declaredTier      @7 :Text $Traits.doc("The tier the producer says the bundle has, for Inv 14 to compare.");
  declaredKind      @8 :Text $Traits.doc("The kind the producer says the bundle is.");
  declaredHttpPort  @9 :UInt16 $Traits.doc("The HTTP port the producer says the bundle serves.");
  declaredIpcSocket @10 :Text $Traits.doc("The IPC socket the producer says the bundle serves.");
}

struct OperatorImagePin $Traits.doc("An operator's image: a row of [[images]] or [[localBuilds]].") {
  ref    @0 :Text $Traits.doc("The image as a bundle declares it ([bundles.external] image).");
  digest @1 :Text $Traits.doc("Its sha256 digest.");
  rootfs @2 :List(RootfsRow) $Traits.doc("The rootfs imported from it, one row per platform.");
}

# The microVM placement runs a rootfs LLO's importer builds from an image for
# one platform (cli/lib/runtime/rootfs-lock.mjs), so a row binds the rootfs to
# the image it came from and to the platform it is for.
struct RootfsRow $Traits.doc("A rootfs imported from an image: a row of [[<pin>.rootfs]].") {
  platform @0 :Text $Traits.doc("The platform it is for, as LLO read it from the image: os/architecture[/variant].");
  digest   @1 :Text $Traits.doc("The rootfs, by blake3-256 over its manifest.");
  image    @2 :Text $Traits.doc("The sha256 digest of the image it was imported from.");
  symlinks @3 :SymlinkMode $Traits.doc("How the import treated the image's symbolic links.");
}

# The registry probe's answer for an image it did not resolve
# (`probeOciDigest`, cli/lib/cluster/resolve-inputs.mjs). An identifier that
# names no registry is refused before any registry is asked, so the probe's
# fourth answer, that none was, is never a reason a pin records.
enum UnresolvedReason $Traits.doc("Why a pin records no digest: what the registry answered.") {
  absent       @0;  # the registry has no such tag
  unauthorized @1;  # it would not show the image to an anonymous request
  unreachable  @2;  # it gave no answer that names a digest
}

enum SymlinkMode $Traits.doc("How LLO's importer treats an image's symbolic links.") {
  preserve @0;  # kept as links; the importer's default since LLO v0.30.0
  refuse   @1;
  resolve  @2;
}
