---
title: "ADR-0070: Placements and channel strength — one graph, lowered per placement"
status: Accepted (2026-11-11)
date: 2026-11-10
tags: [connections, placement, confinement, capability, kubernetes, knative, cloud-run, llo-boundary]
tracking-bead: cloister-bfa5bc
relates_to:
  - 0035-cloister-llo-boundary.md
  - 0038-derive-bundle-image-from-packages.md
  - 0068-confinement-is-a-lattice.md
  - 0069-declared-connections.md
---

# ADR-0070: Placements and channel strength

Tracking bead: `cloister-bfa5bc`. Evidence: `cloister-77870d` (prior-art
pass, LLO's ADR-0046 Q7 decision) and `cloister-bb0142` (live edge proof).

## Context

[ADR-0069](0069-declared-connections.md) makes a bundle's connections declared
data: the service dials a name, and the substrate decides what answers. It says
which target answers in each environment. It does not say **where the bundle
itself runs** in each environment, or **how strongly** a missing connection is
enforced there.

The case behind both questions: a Go service runs on Cloud Run in production.
Locally it should run beside its dependencies with no code change. Some of
those dependencies want strong isolation (a microVM). Others only need to
exist (a container in kind).

Two findings settle the design.

**1. No surveyed deployment system makes a missing edge mean a missing
channel** (`cloister-77870d`, primary sources fetched 2026-11-09).
- Radius has an application graph whose placement changes per environment
  through recipe packs. A connection injects env vars, and an undeclared peer
  can still be dialled by DNS.
- Score lowers one workload spec to compose or Kubernetes, and enforces
  nothing.
- UDS comes closest: declared edges become default-deny NetworkPolicy plus
  Istio ALLOW rules. That is still a policy on a shared network.
- Istio ambient and Linkerd both default to allow.

Capability-shaped absence exists only in runtimes: Fuchsia's capability
routing (where the network is itself a routed capability), Sandstorm, and
workerd bindings.

**2. Cloister plus LLO already delivers it on two placements.**
- **workerd:** a Worker reaches another bundle only through a binding.
  `globalOutbound` is closed by Inv 1.
- **microVM:** on the libkrun tier with hijacking off, the guest has no NIC
  and no implicit vsock. Its only channels are vsock mappings compiled from
  confinement/v1 §6 grants. Run live (`cloister-bb0142`), the guest served on
  its one declared port, and every other way out failed: undeclared vsock
  ports had no answer, TCP and UDP were unreachable, and a guest dial on its
  serve port was reset.

LLO's Q7 decision (ley-line-open-e2c5ce, implemented in -be3711) presents each
declared channel to an unmodified workload as TCP on guest loopback. With that,
the property holds for real workloads, not just for a vsock-speaking probe.

## Decision

### 1. Cloister is a composition and control plane, and a mesh is one projection of it

Cloister holds one graph:
- **nodes:** bundles, each with a placement per environment
- **edges:** ADR-0069 connections
- **authority:** identity, vault slices, confinement

From that graph cloister derives both the **execution topology** and the
**channel mediation**. A service mesh is roughly the second half alone, so
cloister does not need a separate mesh to rediscover what the deployment graph
meant. It is not a mesh, and it does not insist on owning a data plane: each
placement uses the mechanism it already has (§3).

### 2. Placement is declared per environment, beside ADR-0069's targets

```toml
[[bundles]]
name = "orders"
[[bundles.placements]]
env  = "local"
kind = "microvm"          # constructed by cloister + LLO
[[bundles.placements]]
env  = "gcp"
kind = "cloudRun"         # forwarded; deployed by the operator's own tooling

[[bundles]]
name = "payments"
[[bundles.placements]]
env      = "local"
kind     = "kubernetes"   # forwarded to whatever cluster kubectl targets (kind locally)
manifest = "deploy/payments/service.yaml"
```

**Amended 2026-11-10 (`cloister-991e65`):** placements are a list of rows
keyed by `env`, not `placement.<env>` keys, because capnp has no map type
(the same amendment ADR-0069 made for connection targets). `manifest` sits on
the row, so each environment can forward a different rendered file. A bundle
with no rows and `executionMode = "microvm"` is placed `microvm` in every env
implicitly, which keeps clusters written before placements existed lowering
unchanged.

Placements come in two classes, and the class decides what cloister owns.

| Class | Placements | Cloister owns |
|---|---|---|
| **constructed** | `workerd`, `microvm` | the node: artifact → rootfs → start, and its channels |
| **forwarded** | `kubernetes`, `knative`, `cloudRun` | only the edges: the env overlay and policy, never the workload spec |

**Amended 2026-12-05 ([ADR-0089](0089-workerd-is-a-runtime-inside-a-placed-bundle.md)):**
`workerd` is not a placement. It is a runtime that a placed bundle's process
runs, and a Worker has a host, not a placement. The constructed kinds are
`microvm` and `compose`. The `workerd` entries of §3 and §4 are read through
that ADR.

**Forwarded placements parse; they do not own.** A forwarded bundle names
manifests the operator already has. Cloister parses only the name, ports and
env var names, and only to check connections (does the target port exist, and
do the `appProtocol`s match). It forwards everything else untouched, plus an
overlay: the connection env vars, and policy for the declared edges. This
follows ADR-0038, which derives what it needs from an artifact the operator
already publishes rather than having it restated.

*Amended 2027-01-01:* a manifest is still copied unchanged, and what it adds to
its bundle is its operator's. What `cluster.toml` declares the bundle is started
with, the manifest states, or `cluster k8s` refuses it
([ADR-0074](0074-the-graph-is-derived-cluster-toml-holds-intent.md) §4).

*Amended the same day:* one manifest's copy says more than its operator's file
does, the gateway's. `cluster k8s` writes what the gateway serves beside it, and
says which that is in an annotation of its pods, so that the cluster makes the
pod anew once it has changed
([ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md) §4).

Three rules keep this from growing into a platform:
- **Rendered manifests only.** Cloister runs no Helm, no Kustomize and no
  terraform.
- **Parsed with a real parser** (`lint:structured-parse`).
- **No `cluster.toml` field that duplicates a field the forwarded spec already
  has.** Adding one is the signal that cloister has started owning nodes it
  does not construct.

**Knative is supported, not required.** Where the manifest is a Knative
Service, cloister forwards it unchanged. Cloud Run accepts that format directly
(`gcloud run services replace`), and so does Kubernetes with Knative installed.
Otherwise a plain Deployment and Service overlay applies.

**Amendment (2026-11-18): Knative is its own placement kind, `knative`, and
it is checked, not lowered.** The paragraph above treated a Knative Service as
one more manifest a `kubernetes` placement may name. It cannot be, because of
§3: strength is a property of the placement, computed from the kind before any
manifest is read. `kubernetes` is `policy` because of a pod-to-pod
NetworkPolicy plus a default deny. A Knative request reaches its pod through
Knative's own ingress and activator, so that policy would not describe its
path and the default deny would cut it. *(It did not cut it, when that was tried
on 2026-12-31: below.)* A Knative Service under a `kubernetes` placement would
therefore be reported as `policy` while nothing enforced it.

So:

- `kind = "knative"` is a forwarded placement whose strength is `none`. A
  connection that sets `minStrength` above `none` on a knative end fails the
  build by name, through the existing rail.
- `cluster k8s` checks a knative bundle's manifest and writes nothing for it:
  no copy, no namespace, no policy.
  - The manifest holds exactly one Knative Service (`serving.knative.dev`).
  - The bundle declares at most one exposed port, and its number is 80, the
    port a peer dials inside the cluster. The container port is not that.
  - The declared `appProtocol` fits the wire the Service serves, `http1` (the
    default) or `h2c`, by a table that covers every blessed label. A label
    that is not HTTP is refused. A vendor label is not checked.
  - `expose = "edge"` is refused: reachability from outside is the Service's
    own route visibility, which is not read.
- A manifest may be a `kubectl get -o yaml` export: a core `v1` List is
  unwrapped. One file may hold a whole stack and be named by several bundles.
  A bundle's Service is then the Knative Service with the bundle's name, and
  the other Services' containers are not read as its own.
- "One namespace per bundle, named after it" does not apply. That rule exists
  because the kubernetes overlay writes policy per namespace. Several knative
  bundles may share one.
- A Knative Service in a `kubernetes` placement's manifest is refused by name
  and pointed here. *(Since 2026-12-31 so is a Configuration or a Revision:
  below.)* An edge between a `kubernetes` and a `knative` bundle is
  refused: the kubernetes side's default deny would not admit it.
- An object is identified by API group and kind. Before this, a Knative
  Service was read as a core Service because both have `kind: Service`.

Not built: any enforcement for Knative. That needs its own answer for what
`policy` means on Knative's request path.

**Amendment (2026-11-18): what Knative does enforce, and edges between
kubernetes and knative.** The amendment above says nothing is enforced for
Knative. That ran two questions together.

*Can it be reached from outside the cluster?* Knative answers this itself. A
Service labelled `networking.knative.dev/visibility: cluster-local` gets no
external route. That is what `expose = "cluster"` means on a port, so the two
are held together: `cluster k8s` refuses a knative bundle whose port is
`expose = "cluster"` and whose Service lacks the label, and one whose port is
`expose = "edge"` and whose Service has it. `cluster lower` writes the label.
`expose = "edge"` on a knative bundle was refused before; it is now checked.
*(Since 2026-12-31 whatever else in the manifest would lead callers in from
outside is held to `expose` as well: below.)*

*Which in-cluster caller may reach it?* Plain Knative does not answer this. A
request to a Knative Service passes through its ingress and often its
activator, so the pod sees those as the source and a NetworkPolicy cannot tell
callers apart. That needs identity on the request: a mesh. Cloister assumes
none, so an edge INTO a knative bundle stays strength `none`.

That reasoning is about requests into a Knative Service, and the earlier
amendment applied it to every edge between the two kinds. It does not hold the
other way, so both directions are now lowered:

| Edge | What happens on the wire | Strength |
|---|---|---|
| kubernetes → knative | An ordinary in-cluster call, through Knative's ingress. Nothing restricts it. | `none` |
| knative → kubernetes | A direct pod-to-pod call. The target's NetworkPolicy admits the caller's pods: namespace as the Knative Service states it, pods by `serving.knative.dev/service`, the label Knative puts on every pod of a Service. | `policy` |

So an edge's strength is the weaker end's, except knative → kubernetes, which
is `policy`: strength is about whether anything but a declared caller can
reach the TARGET, and there the target is fenced. A Knative caller whose
manifest states no namespace is refused by name, because no policy can say
where its pods run.

**Amendment (2026-11-18): `cluster k8s` writes a directory for a knative
bundle too.** The Knative amendment above says a knative bundle is checked and
nothing is written for it. Nothing to enforce is not the same as nothing to
apply: every bundle had a directory to `kubectl apply` except the knative
ones, and nothing created the namespace their Service lives in. A knative
bundle now gets its manifest, copied unchanged, and the Namespace its Service
names when the manifest does not declare it. Still no NetworkPolicy. The
namespace is the one the Service states, which need not be the bundle's name,
and each printed apply line names it. *Amended 2026-12-30:* a NetworkPolicy
holds what its pods may call (§4). None says who may call it.

**Amendment (2026-11-18): cloister may write a workload's manifest when asked,
and a bundle with no exposed port needs no Service.** §2 says cloister owns
only the edges of a forwarded workload. That holds for a manifest the operator
renders. `cluster lower`
([ADR-0074](0074-the-graph-is-derived-cluster-toml-holds-intent.md) §7) writes
a manifest from the bundle where none exists, as a file to review. It applies
nothing, never overwrites one, and
`cluster k8s` still copies a manifest unchanged whoever wrote it. Separately,
`cluster k8s` required exactly one Service per kubernetes bundle. A bundle
that exposes no port (a job, a worker that only calls out) is reached by
nothing, so it may now declare none. Its NetworkPolicies select every pod in
its namespace, which is the same set: one namespace per bundle. *(Since
2026-12-31 a manifest may hold several Services: below.)*

**Amendment (2026-11-18): any forwarded placement may be a connection end.**
The rule that a connection end must be `microvm`, `kubernetes` or `knative`
was a list of kinds. It is now stated on the category
([ADR-0074](0074-the-graph-is-derived-cluster-toml-holds-intent.md) §6): an
end may be `microvm` or any forwarded kind. A forwarded end that nothing
cloister writes enforces has strength `none`, so `cloudRun` is `none` today
and a connection that sets a higher `minStrength` on it fails the build. A
`cloudRun` end is checked against a rendered plan by `cloister inspect`; no
emitter lowers it, and an edge that joins it to another placement is refused
by `cluster k8s` as before. *(Since 2027-01-01 `cluster lower` does: below.)*
§3's table gives `cloudRun` strength `policy` once its invoker row and ingress
setting are compared with intent, which they are not yet.

**Amendment (2026-11-19): an https address to a Knative bundle is the same
connection.** A Knative Service is dialled on 80. `cluster k8s` therefore
refused a manifest that named one as `https://<name>.<namespace>.svc`,
reading it as port 443 and "the wrong port". But the Service does answer on
443, over TLS, where the cluster's Knative has internal encryption turned on,
and a workload written for a platform that is always reached over https
(Cloud Run) dials exactly that. The manifest was right about what it dials.

An address whose scheme is `https` or `wss`, on port 443, to a knative-placed
bundle is now held to that bundle's connection like any other. Whether 443
answers is a setting of the cluster that no manifest shows, so the command
says so beside the reference; it is accepted, never assumed to work. Nothing
else changes: port 443 with no scheme, https on another port, and https to a
plain `kubernetes` bundle are still held to the declared port. Lowering still
writes `http` for a Knative address, because cloister cannot know the caller
would trust the cluster's certificate.

**Amendment (2026-11-19): a forwarded placement may be described by something
other than a manifest.** A `kubernetes` or `knative` placement row had to
name a rendered YAML file, checked when `cluster.toml` was parsed. But a
cluster may be described by a Terraform plan that declares the Deployment,
and there is then no YAML to name. A row may now omit `manifest`. The
requirement moves to the commands that work from one: `cluster lower` and
`cluster k8s` refuse such a row by name, for the environment they are run
for, and say what to add. *(Since 2027-01-01 `cluster lower` writes none for one
on Cloud Run, and says so: below.)* `inspect` checks the placement against its
plan.
Nothing is credited that was not written: `cluster graph` shows an edge with
such an end as `none`, because cloister wrote no policy for it
([ADR-0075](0075-one-graph.md) §3).

**Amendment (2026-11-19): `compose` is a placement kind.** The compose file
was the one place cloister ran bundles that the placement vocabulary did not
know about. `emit-compose` wrote a service for every external bundle,
whatever its placement, so a bundle that said it was a microVM was also run
as a plain container if compose was what got started. Now:

- `compose` is a constructed kind, beside `microvm` and `workerd`. It takes no
  `manifest` and no `name`.
- `emit-compose` writes a service for each external bundle placed `compose`
  in the env named `compose`, and for no other. The file's header names each
  external bundle it does not run and why.
- The implicit placement has a second half. A bundle with no placement rows
  was implicitly `microvm` if that was its `executionMode`. An external bundle
  with no rows that is not a microvm is now implicitly `compose`, in every
  env: compose is what ran it before placements existed.
- A bundle may be a microvm in one env and a compose service in another. In
  this repository mache is: `microvm` for `local`, `compose` for `compose`.
  That double life used to be implicit.
- A wire with an end compose does not run is refused, naming the placement
  row that would run it. The graph reports such a wire as carried nowhere.

One compatibility rule, stated and not inferred per bundle: a cluster in
which no bundle declares any placement row is emitted as before, with every
external bundle run, and the file says that is why. The first placement row
anywhere ends it.
*Ended 2026-12-31, below: a cluster with no placement row is read as any
other.*

What `compose` lowers, and does not:

| | |
|---|---|
| A port | lowered: `edge` is published on the host's loopback, any other is not (ADR-0069 §2 amendment) |
| A wire | lowered: a socket directory or a network of its two ends (ADR-0075 §5, §6) |
| A connection | lowered between two compose bundles, for env `compose`: a network of the two ends, and the address in any env row bound to it (ADR-0075 §7). Refused by name for any other env, and when one end is not a compose service |

`strengthOf("compose")` is `none` and is not what a wire's strength is read
from: that is worked out per wire from who holds the socket directory or the
network. A kind-level strength for compose would be a guess.

The env name `compose` is fixed. One cluster.toml yields one compose file.

**Amendment (2026-12-31, `cloister-ca2582`): compose runs the bundles placed
`compose` for env `compose`, and no others.** Two readings of a placement did
not agree with what ran.

- A row of kind `compose` could name any environment, and the compose file is
  written for one. A bundle with `env = "local"` and `kind = "compose"` was
  started by nothing: the file left it out, and `cluster up --env local`
  skipped it as a service in that file. So a row of kind `compose` names env
  `compose`, and one for another env is refused when `cluster.toml` is parsed.
  A bundle with no rows that is not a microVM is still placed `compose` in
  every env, and compose runs it.
- The compatibility rule above is ended. In a cluster with no placement row,
  compose ran a bundle with `executionMode = "microvm"` as a plain container,
  while `cluster graph` and `cluster up --env` read it as a microVM. One
  function now says where a bundle with no rows runs, for compose too
  (`placementFor`). A bundle that is a microVM in one environment and a compose
  service in another has a row for each, as mache has here.

`cluster up` names each bundle compose does not run, and why, as
`cluster up --env` does. It refuses a cluster that has none for compose to run
before it asks the engine anything. The container an earlier run made of a
bundle compose no longer runs is removed by the next `cluster up`, or by
`cluster down` where compose has none left to run (ADR-0071).

**Amendment (2026-11-18): the addresses a manifest dials are held to the
declared connections.** This section says a forwarded manifest is parsed for
"the name, ports and env var names". Until now only ports were read. A wrong
service in an env var was found at runtime.

`cluster k8s` now reads the strings a container actually starts with, for
`kubernetes` and `knative` placements alike: its environment, `args` and
`command`, in containers and init containers, of Pods, Deployments,
StatefulSets, DaemonSets, ReplicaSets, Jobs, CronJobs and Knative Services.
*(Since 2026-12-30 of ReplicationControllers too, below, and of Knative's
Configurations and Revisions, §4.)*

The environment is resolved the way Kubernetes resolves it, because only the
value that wins is one the container can dial:

1. `envFrom` brings in every key of each ConfigMap or Secret, in order. A
   later source overrides an earlier one.
2. Each `env` entry overrides anything before it with the same name. An entry
   is a literal `value`, or a `valueFrom` reference to one key of a ConfigMap
   or Secret.
3. A variable reference in an env value expands from the variables defined
   before it. In `args` and `command` it expands from the whole result.

A ConfigMap or Secret is read only when it is an object in the same manifest.
A reference to one that is not there is reported as unread. It still
overrides: an earlier value of that name is dropped, never reported as the one
in effect. A Secret in the manifest is read for the address in it, and under
the same rule as every other value: it is never printed.

It reads addresses, not URLs. `http://orders.shop.svc`, a bare
`dolt.dolt.svc.cluster.local:3306` and a DSN such as
`root@tcp(dolt.dolt.svc:3306)/shop` each name a host, and the scheme is not
what makes an edge.

- An address resolves to a bundle only by exact match on that bundle's Service
  name and namespace. *(Since 2026-12-31, on those of any Service of its
  manifest: below.)* The cluster DNS name counts anywhere in a value, with or
  without `.cluster.local`. `<service>.<namespace>` and a bare `<service>`
  count only where the value puts them in host position (after a scheme or an
  `@`, or before a `:port`), and a bare name only in the source's own
  namespace.

  *Amended 2027-01-01:* a name may end with the root's dot, after which a
  lookup adds nothing to it (`orders.shop.svc.cluster.local.:8080`). It names
  the same Service, and its port is the one after the dot. That port was not
  read before, and the one the scheme implies was taken for it: a manifest that
  dialled the declared port by such a name was refused, and one that dialled
  another was taken. Whether a Knative Service answers to such a name is for its
  ingress to say (ADR-0073), and `cluster k8s` does not.
- An address that resolves to another bundle needs a declared connection to it
  in that env. Its port, when stated or implied by `http`/`https`, must be one
  a declared connection reaches. Otherwise the build fails by name.
- A cluster DNS name that resolves to no placed bundle is reported and not
  checked. It may be a typo, or a service cloister does not place.
- A declared connection that no value names is reported, not refused. The
  address may come from a ConfigMap or Secret outside the manifest, or a file.
- A value is never printed. It may hold a password. Only the host and port
  that were recognised appear in a message.

Not read: a ConfigMap or Secret that is not in the manifest, and files mounted
into the container.

**Amendment (2026-12-08): what the address check could not hold is a note with
a kind, and a caller may refuse a kind.** The amendment above reports three
things and refuses none of them: a cluster DNS name that is no placed bundle,
a reference to a ConfigMap or Secret that was not read, and a declared
connection no value names. Each was a line of output in a run that exited 0,
so nothing in CI could hold a manifest to its declaration. Reading the three
again also found one kind of name that was never read, and cases certain
enough to refuse without being asked.

1. **A name under a Service is that Service.** Only
   `<service>.<namespace>.svc` was recognised. The specification of the
   cluster's DNS defines more names than that under `svc`, and each has the
   Service and its namespace as the two labels before it: a pod of a headless
   Service is `<hostname>.<service>.<namespace>.svc`, and a port's SRV record
   is `_<port>._<proto>.<service>.<namespace>.svc` (Kubernetes DNS-Based
   Service Discovery, version 1.1.0, sections 2.3 to 2.5). Such a name was
   not read at all, so an address written with a pod's name passed with no
   connection declared. It is now held to the declared connections like the
   Service's own name.
2. **A cluster DNS name in a `kubernetes` bundle's namespace that is not its
   Service fails the build.** That namespace is the bundle's own: its manifest
   is kept inside it and holds at most one Service, and no other manifest
   puts an object there (3). *(Since 2026-12-31 it may hold several, and the
   run knows each: below.)* So the run knows everything it applies in that
   namespace, and the name is none of it. Where the cluster enforces
   NetworkPolicy, something applied there by hand would not answer either:
   the default-deny policy written in the namespace selects every pod in it,
   and a policy admits a caller only to the pods the bundle's Service
   selects. The message names the Service that is there, or says the bundle
   exposes no port. A short name that matches nothing
   (`<service>.<namespace>`, or one word) is still read as nothing: without
   `.svc` it may be a public host.
3. **No other bundle's manifest puts an object in a `kubernetes` bundle's
   namespace, or declares that Namespace.** The same ownership, from the
   other side, and what makes 2 true. A `kubernetes` bundle's own manifest
   was already kept inside its namespace. A `knative` bundle's manifest
   could still state that namespace on any object, and was accepted. A
   Knative Service there would be cut off from Knative's ingress and
   activator by the default-deny policy, the path every request to it takes.
   A workload there would run under policies written for another bundle's
   pods, and a ConfigMap or Secret there would be read by them. Each is
   refused by name.
4. **A reference is resolved where the cluster resolves it: in the pod's
   namespace, whichever manifest holds the object.** The ConfigMaps and
   Secrets of every manifest the run reads are candidates, each in the
   namespace it states, or else the one its manifest is applied in. A pod's
   reference resolves to the one of that name in the pod's namespace. Two
   definitions with the same entries are one answer: one export shared by two
   bundles is read twice. Two that differ are not read, because which of them
   a pod starts with depends on the order they are applied in, and the note
   names both files. A Knative Service that states no namespace is applied in
   kubectl's current one, which nothing here knows, so its references resolve
   only within its own manifest.

   This reaches less far than it reads. A `kubernetes` bundle's namespace
   holds only its own manifest, so nothing changes for one: a ConfigMap kept
   in a file beside the manifest is still not read. It helps `knative`
   bundles that share a namespace. A placement that names more than one file
   is what closes the rest, and the amendment below is that.
5. **Every note has a kind**, in the words `inspect` uses for its findings
   ([ADR-0073](0073-resource-facts-are-imported-never-granted.md) §5):

   | Kind | What it says |
   |---|---|
   | `evidenced` | a value names a declared connection's target |
   | `undeclared` | a cluster DNS name that is no bundle placed here, outside every `kubernetes` bundle's namespace |
   | `unknown` | what could not be read: a reference that resolved to nothing, or to two definitions that differ, and a declared connection no value names. A connection whose address `cluster.toml` says is in a secret is one of these, as it is in `inspect` |
   | `declared` | a variable that reads the key of the Secret `cluster.toml` declares for it. A secret's value is never in a manifest that is safe to keep, so there is nothing to read, and the declaration accounts for the reference |

   *Since 2026-12-30 a port with `expose = "edge"` has notes of its own (§3,
   amendment of that date): `evidenced` for each caller the manifest's policies
   admit to it, and `unknown` where they admit none. A policy of the manifest is
   evidence of a connection too, where it names the namespace the connection
   reaches (§4, last amendment).*

   A note is printed with its kind first
   (`cloister cluster k8s: undeclared: …`), in a run that is refused and in
   one that is not. `cluster k8s --fail-on undeclared,unknown` exits 3 when a
   note of a named kind is reported. It prints each one and writes nothing,
   as `--locked` writes nothing. The flag, how it is parsed and the exit code
   are `inspect --fail-on`'s (`cli/lib/fail-on.mjs`). There is no
   `contradicted` to name here: what contradicts a declaration already fails
   the build, with exit 1.

**Why `undeclared` is not refused without being asked.** A cluster DNS name
outside every bundle's namespace may be a typo. It may also be something
cloister does not place: the cluster's own DNS, a metrics collector, a
database an operator runs. `cluster.toml` cannot declare such a target today,
because a connection's target in an env is a bundle
([ADR-0069](0069-declared-connections.md) §1). Refusing it by default would
refuse a correct manifest and offer no declaration that makes it pass. When a
connection can name a target that is not a bundle, refusal becomes the
default. (One can now, and it is: see the amendment below on a cluster DNS
name no connection declares.)

The kind smoke passed `--fail-on undeclared,unknown` in its three scenarios
(`dev/lowered-kind.sh`), and passes `--fail-on unknown` since that
amendment. What `cluster lower` writes leaves no note of either kind, and
`cli/test/cluster/lower.test.mjs` holds that in `task lint`.

Still not read: a ConfigMap or Secret that no manifest of the run holds, and
files mounted into a container. A whole Secret taken with `envFrom` names no
variable, so no env row can account for it, and it is `unknown`.

**Amendment (2026-12-08): a placement's manifest may be several files.** Point
4 above ends on what it did not reach. A `kubernetes` bundle's manifest was
one file, so a ConfigMap or Secret kept in a file beside it was not read, and
the address in it was held to nothing. It was not copied either, so the
directory `cluster k8s` wrote for the bundle was not all there was to apply.
Manifests are often kept this way: a chart rendered to a file for each
template, a build written out one object to a file, and the manifest
`cluster lower` writes, which refers to a Secret by name and never holds it.

A placement row may list the rest of its manifest:

```toml
[[bundles.placements]]
env = "local"
kind = "kubernetes"
manifest = "web.yaml"
extraManifests = ["web-config.yaml", "web-secrets.yaml"]
```

1. **The files are one manifest.** Every rule of this section reads them
   together. A bundle that exposes a port declares exactly one core Service
   across them, in whichever file. *(Since 2026-12-31, one at least that
   presents each port: below.)* Each object is held to the bundle's
   namespace. The address check reads the containers of every file, and
   resolves a reference among the ConfigMaps and Secrets of every file.
   `--locked` holds each file's images. The node port a microvm caller dials
   is read from the file that holds the Service. A message about one object
   names the file it is in, and a message about the manifest as a whole names
   every file.
2. **Each file is named.** The list holds files. It takes no directory and no
   pattern, so what is read and what is applied is what the row says, and a
   file that appears in a directory is not applied by a run nobody changed.
   Kustomize names each file of a build the same way, and lists globs among
   the features it leaves out on purpose ("Globs in kustomization files",
   Eschewed Features, in its documentation).
3. **`manifest` is still one file, and the list is a second field.**
   `cluster lower` writes the file `manifest` names, and needs one name to
   write. The listed files are the operator's: lowering never writes one, and
   `cluster k8s` refuses a row whose listed file cannot be read, by the
   bundle that names it. The schema is also append-only
   ([ADR-0004](0004-capnp-manifest.md)), so a field cannot change from one
   path to several.
4. **Each file is copied unchanged, under a name that keeps the order to
   apply them in.** `kubectl apply -f <directory>` reads a directory's files
   in name order and applies each object as it reads it. It sorts nothing by
   kind, and it refuses an object whose namespace does not exist yet. So the
   order is: a file that declares a Namespace, then the listed files in the
   order the row writes them, then `manifest`. What a workload reads is
   applied before the workload, and a row that needs another order among its
   listed files writes them in it. One file keeps the name it had,
   `10-<file>`. Several are `10-<position>-<file>`, with the position padded
   to one width. A row that gains a file changes those names, and
   `cluster k8s` already refuses an `--out` that holds a file the run would
   not write.
5. **A copy's name is one kubectl reads.** In a directory kubectl reads only
   the files whose names end `.json`, `.yaml` or `.yml`, and skips any other
   without a word (`FileExtensions` and `ExpandPathsToFileVisitors` in
   `k8s.io/cli-runtime`, read at v0.37.3). A manifest the operator calls
   `rendered` was copied as `10-rendered`, and applying the directory left
   the workload out. That was so for the one `manifest` before there was a
   list. A copy whose name would be skipped now has `.yaml` added. What is in
   it is unchanged: kubectl decodes a file as YAML or JSON by its content.
6. **Two files of one manifest that define a ConfigMap or Secret differently
   are not read**, as two manifests that do are not (point 4 above). The one
   a pod starts with is the one applied last. Reading that off the order
   would make what the check found depend on it. The note names both files.
7. **`toml-to-cluster` refuses**, by name: a list on a constructed kind, a
   list on a row with no `manifest`, a path that is not relative to the
   cluster directory or is spelled with `.` or `..`, and a file named more
   than once in `manifest` and the list together.

**A Secret in a listed file is read.** The 2026-11-18 amendment already says a
Secret in the manifest is read for the address in it and never printed. A
Secret kept in a file of its own is in the manifest once the row lists the
file. That changes what `declared` means in the table above, which says a
secret's value is never in a manifest that is safe to keep. `declared` is now
a variable that reads the Secret key `cluster.toml` declares for it, where no
file read defines that Secret. A secret that holds a credential is not kept in
a file, and the declaration is where its reference ends. One that holds only
an address may be. A row that lists its file has the address read and held to
the connection, and the edge is then `evidenced` where it was `unknown`. The
header `cluster lower` writes says so beside each Secret it asks the operator
to create for a connection's address.

The topology page
([ADR-0087](0087-a-page-that-restates-a-declaration-is-rendered-from-it.md))
states each field a placement row sets. It left out two, `container` and
`secrets`. It now takes the fields from the schema, and the build fails on a
field it has no wording for.

The kind smoke holds this on a real cluster (`dev/lowered-kind.sh`,
`test/e2e/lowered-kind`). `reader` takes the server's address from a Secret
in a file of its own, and runs in a Namespace its operator wrote in another.
The row lists the Namespace's file last. It is applied first, or the Secret
would be refused for want of it. The smoke reads the address from inside the
pod, dials it, and finds the operator's label on the Namespace.
`cli/test/cluster/extra-manifests.test.mjs` holds the rest in `task lint`.

Still not read: a ConfigMap or Secret that no listed file holds, which
something else creates in the cluster, and files mounted into a container.

**Amendment (2026-12-08): a cluster DNS name no connection declares fails the
build.** The amendment on note kinds left `undeclared` a note, for one reason:
a connection's target was a bundle, so refusing a name that is no bundle
would refuse a correct manifest and offer nothing to declare. It said refusal
becomes the default once a connection can name a target that is not a bundle.
[ADR-0069](0069-declared-connections.md) §1, amended the same day, gives a
connection that target: a Kubernetes Service cloister does not place, by its
name, namespace and port. So:

1. **A cluster DNS name no declared connection reaches fails the build,
   whatever the flags say.** A name that is a declared Service target of the
   container's own bundle is held like a bundle's: the address must state the
   declared port or none, and the reference names the connection. Any other
   name ending `.svc` or `.svc.cluster.local` is refused, and the message
   gives the `kubernetesService` target to declare, with the port the
   address states. A short name that matches nothing (`<service>.<namespace>`,
   or one word) is still read as nothing: without `.svc` it may be a public
   host.
2. **`undeclared` is no longer a note of `cluster k8s`**, and
   `--fail-on undeclared` is refused as a usage error (exit 2) that says
   what took its place. It is not accepted and ignored: a CI step that asked
   for it would then pass believing it asked for something. `unknown` is the
   one kind left to name. `inspect`'s `undeclared` is a finding about a
   plan, and is unchanged.
3. **There is no lenient mode.** One would pass a typo, which is what the
   check is for, and whether a name is a typo is not read off its form. A
   Service the cluster runs for its own reasons is declared once, as any
   other target is.

What an existing cluster sees: a manifest that names a Service cloister does
not place, and passed with a note, now fails until a connection declares the
Service. The message names what to write.

`dev/lowered-kind.sh` holds this on a real cluster: `caller` reaches
`ledger`, a Service its operator applies in a namespace nothing of cloister's
is in, and `cluster k8s` runs with `--fail-on unknown`.
`cli/test/cluster/placements-k8s.test.mjs` holds each refusal in
`task lint`.

**Amendment (2026-12-30): a manifest is read as kubectl reads it.** A manifest
is its operator's. `cluster k8s` checks what it says and copies it unchanged,
and kubectl applies the copy. A check of another reading says nothing of what is
applied. kubectl does not read YAML as version 1.2 has it, which is what the
`yaml` package reads, and it may take one document for several objects. This is
what kubectl 1.37.4 did on a kind cluster on 2026-12-30:

- **A document with `items` at its top is a list, whatever its kind.** kubectl
  applies what it lists, and not the document itself. An item that states
  neither an `apiVersion` nor a `kind` has the list's `apiVersion`, and its kind
  less `List`. The API gives a list so (`kubectl get --raw`): a
  `NetworkPolicyList` whose items say neither. `kubectl get -o yaml` writes a
  `List` whose items say both.
- **A value written plain is what YAML 1.1 and Go make of it.** `yes`, `on` and
  `y` are true, `0644` is 420, and `1_000` is 1000. A date is text, and so is
  `1:20`, which YAML 1.1 has as a number of base sixty.
- **`<<` merges** a mapping, or a list of them, into the mapping it is in.

`manifestObjects` (`cli/lib/cluster/manifest-objects.mjs`) reads a manifest so,
for every check of this ADR, and for the CRDs a checkout gives
`cloister inspect`
([ADR-0073](0073-resource-facts-are-imported-never-granted.md)). It is the one
reader of a manifest that ships. What it does not read alike it refuses, with
the line and what to write instead. These are the ones an operator may well
write:

| In a manifest | What kubectl makes of it |
|---|---|
| a key written twice in a mapping, two `<<` in one, or a `<<` after a key it gives a value for | The last one counts. So a merged value replaces the one written before it, where YAML's merge leaves a key that is there. |
| two keys that JSON writes alike, such as `yes` and `"true"` | Either one's value: two runs gave two answers. |
| a key that is a number with a fraction or an exponent, a whole one past 2^53, or no finite one | The number as Go writes it: `1.50` is the key `1.5`, and `.NaN` is `.nan`. |
| a tag of YAML's own other than `!!str`, such as `!!int` | The value as that type. |
| a document that begins after `...` with no `---` | It is left out, and nothing says so. |
| a JSON object right after another | Two objects. |
| a list as an item of a list | `kubectl apply` refuses it, and `kubectl create` leaves out what it lists. |
| lines that end in a CR alone, and the characters NEL, LS and PS | Each ends a line, in a comment too, so what follows it there is read. |

The others are forms that few write, such as `{?a}`, an anchor named `&a:b`, or
the line `---# c`. `cli/test/cluster/manifest-objects.test.mjs` has each with
its refusal. All can be written so that every reader reads them alike. A refusal
repeats at most a key of the manifest, since a value may be a Secret's: of what
is no YAML it gives the parser's code with the line and the column.

**Rejected:**

- *The `yaml` package's own YAML 1.1 mode.* It makes times of dates, and a
  number of `1:20`, and merges in another order. It reads 82 of the recorded
  manifests otherwise than kubectl did.
- *Refusing each value that YAML 1.1 and 1.2 read differently.*
  `defaultMode: 0644` is one, and it is how a file's mode is written.
- *Writing out what was read, in place of a copy.* The file applied would no
  longer be the one its operator reviewed, and its comments would be gone (point
  4 of the amendment on several files, above).
- *Asking the installed kubectl for its reading*
  (`kubectl create --dry-run=client -o json`). It asks a cluster which kinds
  there are, and `cluster k8s` needs neither.

What kubectl made of each of 325 manifests is recorded
(`cli/test/fixtures/kubectl-reads.mjs`). In `task lint`,
`cli/test/cluster/manifest-objects.test.mjs` holds the reading to that, or to
the refusal the manifest is there for. CI's kind job asks the kubectl it runs
about each again (`dev/kubectl-reads.mjs`).

A record holds what somebody thought of. So the job asks about manifests made by
chance too (`cli/test/fixtures/generated-manifests.mjs`): each thing YAML has,
in the forms it takes, and pieces of it put one after the other. It makes
80,000, asks kubectl about those that cloister reads, some 26,000, and fails
where one is read otherwise. Their seed is fixed, so each run asks the same, and
a test in `task lint` holds that they meet each refusal of the record. With
another seed the script looks for what nobody has seen. Before this was written
40 million were made in that way. What the first 26 million of them showed is
refused now, or read as kubectl reads it. Of the last 14 million, kubectl was
asked about 4.1 million, and read none otherwise.

On the same day 36 files that widely used projects publish were read. None was
refused, and each of the 830 objects kubectl printed of them was read alike.

All of it is kubectl's reading, of the release CI runs. Another release, or
another tool that applies the copies, may have its own.

A `ReplicationController`'s pods are read too, for their addresses, their images
and their node's network. With it, each kind of Kubernetes' own that runs pods
is read. The OpenAPI document of its 1.37.0 API server has a pod's spec in one
more, `PodTemplate`, which runs none.

**Amendment (2026-12-31, `cloister-ca2582`): a bundle's manifest may hold
several Services.** `cluster k8s` took one at most, and asked for exactly one
where the bundle exposes a port. Of the 36 files above, 22 hold a Service, and
16 of those hold several in one namespace: one for metrics beside the one that
clients call (`argocd-server`), one that is published beside one that is not
(`frontend` and `frontend-external`), or one for each workload. None of the 16
could be the manifest of one bundle.

It may hold as many as its operator runs, and each is held to this:

1. **A Service presents a declared port when it has a port of that name, number
   and `appProtocol`, over TCP.** What a Service is called is not read. Each
   port that peers may reach is presented by one Service at least, or the build
   fails and says what each Service lacks. In the files above 83 pairs of
   Services in one namespace have a port of one name. In 52 of those it has
   another number in each, so the name alone says nothing.
2. **A headless Service presents one only where its pods answer at the declared
   number.** It has no address of its own, and its name gives those of its pods,
   so a caller arrives at a pod at the number it dials. "This field is ignored
   for services with clusterIP=None", the API says of `targetPort`
   (`ServicePort`, `core/v1`). On a kind cluster a caller of one with `port: 80`
   and `targetPort: 8080` was refused at 80.
3. **A Service that presents no declared port is for the bundle's own pods.**
   They call each other on any port (§4), and the policies `cluster k8s` writes
   admit nobody else there. `cluster.toml` says nothing of it.
4. **Every Service selects pods.** One of type `ExternalName` and one with no
   selector are refused, since a name in the bundle's namespace is read as the
   bundle's own pods. So are two of one name: kubectl applies both, and the
   later one takes the place of the other.
5. **One selector names the pods that answer at the declared ports.** Who may
   call a bundle is one policy (§4), with one `podSelector`, and each of its
   rules holds for every pod that it selects.
   - It takes the labels that the Services presenting those ports select by. A
     Service that selects some of another's pods, by more labels, adds none.
     Where the labels of the others differ in the value of one, the policy
     selects by each of the values (`matchExpressions`, `operator: In`). Of the
     151 pairs of Services in one namespace of the files above, 8 have the same
     labels and 125 differ so. Where they differ otherwise the build fails: the
     pods of one can be a bundle of their own.
   - Services may send a declared port to different ports of their pods. The
     rule for the port lists each, by the number or the name that the Service
     gives. A name is each pod's own: on the same cluster a rule that named a
     port admitted one pod at 8080 and another at 9090, as the containers of
     each number it, and neither at the other. The build fails where the rule
     would open some other port of a pod, one that no Service sends those
     callers to. The way out is to name the port in the containers, and to give
     that name as the `targetPort` of each Service that presents it.
6. **What may be published is asked of each Service** (§3). One of type
   `NodePort` or `LoadBalancer`, or with `externalIPs`, is taken where each of
   its ports goes, in every pod it selects, to one with `expose = "edge"`, or to
   one a microvm bundle dials (§3, amendment of the same date). *(Since
   [ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md)
   §15, of the same date, one with `externalIPs` is refused.)* So a bundle that
   has other ports too publishes that one by a second Service, as the header
   `cluster lower` writes says. Such a port and another that go to one port of a
   pod are refused, whichever Services send there.
7. **An address names a Service that presents the port it is for.** The name of
   any Service of a manifest is an address of that bundle. The build fails where
   no declared connection reaches a port that this Service presents.
8. **A microvm bundle dials the node port that one Service states.** Where none
   states one for the port, or several do, the build fails: cloister does not
   choose it.

What a port means where a field of it is not set was asked of an API server on
2026-12-31. A Service's `targetPort` that is absent, empty or 0 is the port's
own number. A `protocol` that is absent or empty is TCP, on a Service's port and
on a container's. On a NetworkPolicy's port an empty one is refused.

Rejected:

- **A field in `cluster.toml` that names the Service of each port.** The
  manifest says it, and the two could disagree.
- **A policy for each Service, or for each port**, with a selector of its own.
  That needs none of point 5's limits. But `kubectl apply` removes no object it
  is no longer given, so the policy of a port that is declared no more would go
  on admitting (§4, amendment of 2026-12-30).
- **A selector of every pod in the namespace.** It would open the number of a
  declared port on pods that no Service presents, a database's beside a web
  server's.
- **Asking every Service to send a declared port to one port of the pods.** It
  is simpler to hold, and refuses two Services that send one port to two ports
  of the same pods (`kourier` and `kourier-internal`, in the files above).

`cli/test/cluster/manifest-services.test.mjs` works out who gets through to
which pod for each arrangement of Services, and holds each refusal. CI's kind
job runs a bundle of two workloads behind four Services (`store`, in
`test/e2e/lowered-kind/cluster.toml`). The caller that `cluster.toml` declares
reaches the three that present the port, and is refused at the fourth, which is
for the bundle's own pods. A pod that is no bundle's is refused at the three.
Before this amendment `cluster k8s` refused that manifest.

**Amendment (2026-12-31, `cloister-ca2582`): callers outside the cluster reach a
Knative bundle where its port says so, and by no other way.** The amendment of
2026-11-18 holds the label of a Knative Service to its port's `expose`. A
manifest may hold more than that Service, and `cluster k8s` copied the rest as
it was. Each of these led a caller outside the cluster to a Service that has the
label, or to its pods (tried on kind 0.33.0 with Knative Serving 1.24.0, in a
cluster with a domain of its own):

| What is in the Service's namespace | What it leads to |
|---|---|
| a Route with no label | a Configuration or a revision by its name, another Service's there too |
| a DomainMapping, with the label or without | a Knative Service, a Route or a core Service by its name |
| an `Ingress` of `networking.internal.knative.dev`, which Knative makes of each Route | what is written in it |
| an Ingress, with ingress-nginx | a core Service that selects the pods, such as the one that Knative makes for each revision (`<revision>-private`). With an annotation that sets the `Host`, the Knative Service too |
| an HTTPRoute of the Gateway API, with Envoy Gateway, or one of another namespace where a ReferenceGrant lets it | a core Service, as an Ingress does |
| a core Service of type `NodePort` or `LoadBalancer` | the pods that it selects |

Who calls a `kubernetes` bundle is its policies' to say (§4). Under the default
deny that `cluster k8s` writes there, an Ingress and a DomainMapping brought
nobody to one, and did once a policy opened the port, as an `edge` port's does.
So its manifest may hold any of these. No policy says who calls a Knative bundle
(§3), so its manifest is held instead:

1. **The Service has the label, unless its bundle's port has
   `expose = "edge"`.** A bundle that exposes no port was not asked before.
2. **A Route or a DomainMapping leads to Knative Services whose bundles' ports
   have `expose = "edge"`.** A DomainMapping names the Service, or its Route,
   and a Route its Configuration (`configurationName`). Knative gives both the
   Service's name. It is looked up in the object's own namespace, where several
   bundles may be. A revision's name does not say whose it is, so a Route that
   names one is refused. A Route with the label leads nobody in, and is taken.
3. **Nothing else in the table is taken, whatever the port says**, nor are the
   Gateway API's four other kinds of route, which were not tried.
   `expose = "edge"` on a Knative bundle is the route that Knative gives it. An
   Ingress leads to a core Service, and that to whichever pods and port it says,
   which nothing holds here.

Whoever runs the cluster may put an ingress or a load balancer in front of
Knative's own, apart from these manifests. Two more things are theirs to say:

- **The cluster's domain** (`config-domain`). While a cluster named none, no
  Knative Service answered outside it. One with the label and one without each
  had a URL that ended in `svc.cluster.local`, and neither was found from
  outside.
- **Which namespace has a name.** A ClusterDomainClaim gives one to a namespace.
  It is in no namespace itself, so no manifest holds one
  ([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md)
  §15). Or the cluster lets each namespace claim the name that its DomainMapping
  states (`autocreate-cluster-domain-claims`). The first to do so has it, and
  the DomainMapping of a second was refused the name.

**A program opens none of these ways either.** What a Knative bundle's program
may write at its cluster's API server is held to the same list, and its Knative
Service with it (ADR-0078 §15).

**Knative runs no pod in a `kubernetes` bundle's namespace.** A Knative Service
was refused there. So are a Configuration and a Revision now, and a right to
write any of the three. The first of these amendments gave as the reason that
the default deny would cut Knative off from the pod. It did not. A Service made
in such a namespace was answered from outside at once, and half a minute later.
It was not once Knative's activator and ingress had been started anew, and was
again once its pod had. The likely reason is a pod's first moment (ADR-0078
§10): Knative connects to the pod before the network holds it, and keeps the
connection. A Configuration by itself was answered too, by a DomainMapping of
the core Service that Knative makes for its revision.

Prior art: Cloud Run has one setting for this, `ingress`, and "All network
ingress paths are subject to the resource's ingress setting". The paths are a
service's default URL, "Any configured domain mapping", and any load balancer
([restricting network
ingress](https://docs.cloud.google.com/run/docs/securing/ingress), read on
2026-12-31).

**What is not held yet:**

- a kind of another project's that leads callers in, such as a mesh's own route.
  `cluster k8s` knows Kubernetes' own kinds, Knative's and the Gateway API's,
  and copies any other;
- an object that somebody applies apart from the manifests;
- the name that a DomainMapping states, which another bundle's may state too
  (ADR-0078 §15).

Rejected:

- **Take an Ingress, an HTTPRoute or a node port where the port has
  `expose = "edge"`.** Each leads past Knative's route, to a core Service. What
  that selects, and at which port, would have to be held as well, and Knative's
  route is there already.
- **Look up which Service a revision is of**, where a Service's template gives
  it its name. A Service splits its calls between its own revisions by its
  `traffic`. The name that a tag of it has answers where the Service does: that
  of a Service with the label was not found from outside.
- **Refuse these in a `kubernetes` bundle's manifest too.** Its operator brings
  callers in by them, and its policies hold whom they bring.
- **A list of other projects' kinds to refuse.** It would name some, and take
  the next.

`cli/test/cluster/knative-routes.test.mjs` holds each of these, and
`cli/test/cluster/manifest-rights.test.mjs` what a program may write. CI's
lowered-knative job asks from a host outside the cluster. `site`, whose port has
`expose = "edge"`, answers there by its own name and by the one that a
DomainMapping gives it. `web`, whose port has not, has no name there.

**Amendment (2027-01-01, `cloister-ca2582`): a bundle placed on Cloud Run is
lowered to Terraform, as a file to review.**

A plan of Cloud Run services could be drafted into a `cluster.toml`, and each
bundle written for kind from there. There was no way back: a bundle that
`cluster.toml` declared first, and that ran on kind, was written again by hand
for Cloud Run. `cluster lower` writes it now, as it writes a manifest for
Kubernetes (amendment of 2026-11-18): one file a bundle, where its placement row
says, once. Its operator reads it, keeps it with their own configuration, and
applies that. Cloister runs no Terraform and never reads the file again.
`cloister inspect --env` holds the plan that it renders to `cluster.toml`, as it
holds any.

The file is Terraform, so its path ends in `.tf`. Of production, Google's page
on Compose says "we recommend using Terraform" ([Deploy services using
Compose](https://docs.cloud.google.com/run/docs/deploy-run-compose)). Terraform
also has what this needs: an address can be a reference to what is made first, a
grant is a resource like any other, and a comment says where each part came
from.

| `cluster.toml` declares | The file has |
|---|---|
| the bundle | a `google_cloud_run_v2_service`, or a `google_cloud_run_v2_job` for `runs = "job"`, and a `google_service_account` of its own that it runs as |
| its image | the image by its digest ([ADR-0083](0083-every-placement-runs-images-by-digest-resolved-for-you.md)), without a tag: Cloud Run takes one "with a tag" or "with an exact digest" ([deploying](https://docs.cloud.google.com/run/docs/deploying)) |
| its entry point, arguments and variables | the same, character for character |
| a secret | its name and version in Secret Manager, and `roles/secretmanager.secretAccessor` on it for the bundle's account. Never a value |
| a connection | the target's address, and `roles/run.invoker` on the target for the bundle's account. Of a database, the address alone (below) |
| its limits | the same, and `cpu_idle`: a service has a CPU only while it answers unless it is told otherwise, and giving it limits tells it otherwise |
| its port | where its container listens, as `http1` or `h2c` by the port's `appProtocol` |
| `expose = "cluster"` | `INGRESS_TRAFFIC_INTERNAL_ONLY` |
| `expose = "edge"` | `INGRESS_TRAFFIC_ALL` and `invoker_iam_disabled`, "The recommended way to make a public service" ([public access](https://docs.cloud.google.com/run/docs/authenticating/public)) |

**Its placement row says what it is called there.** On Kubernetes a bundle has a
namespace, and what `cluster lower` writes is named after the bundle whatever
its row's `name` says
([ADR-0074](0074-the-graph-is-derived-cluster-toml-holds-intent.md) §4). The
services of a project and region share their names, so there a bundle may have
to be called otherwise, and `name` says how. `inspect --env` looks for it under
that name already. Its account has the same name, where Google takes it: one of
6 to 30 characters. A shorter name has `-cloud-run` after it, and a longer one
is cut, and told from another by eight digits of its SHA-256. Two bundles whose
accounts would be one are refused. In the module each resource is called what
the bundle is, so an operator's own files can refer to it.

**A service is reached by https on port 443**, wherever its container listens,
and its row says so (`[[bundles.placements.ports]]` with `port = 443`), as a
Knative one's says 80. Its host is known once Google has made it. Where a bundle
calls another whose file is in the same directory, the address is a reference,
and Terraform makes the other first. Of two that call each other neither can be
first, and a service that is described elsewhere is no resource of the module.
Those are given the service's deterministic URL, which "lets you predict the
service URL before the service is created" ([HTTPS
requests](https://docs.cloud.google.com/run/docs/triggering/https-request)). It
is made of the service's name, its project's number and its region. A text that
has `http://` before an address is refused. `${CLOISTER_CONNECTION_URL_<name>}`
is the whole URL, with each placement's own scheme.

**Google asks two things of a call**: how it came, and then who makes it
([ingress](https://docs.cloud.google.com/run/docs/securing/ingress)).

- *How it came.* A call from Cloud Run to a service that is reached from inside
  alone "must use the VPC network to be considered internal" ([private
  networking](https://docs.cloud.google.com/run/docs/securing/private-networking)).
  So a bundle that makes one sends all its traffic by a subnetwork, which its
  operator names and which needs Private Google Access. What it sends to other
  hosts leaves that way too. So where it declares `outside = "any"`, that
  network needs a way out, such as Cloud NAT. Where it does not, this file keeps
  it from no host, and says so
  ([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md)
  §10).
- *Who makes it.* Each connection is one grant to the caller's account, and
  nobody else is given one. But the program has to say who it is: it sends a
  Google-signed ID token with each call ([service to
  service](https://docs.cloud.google.com/run/docs/authenticating/service-to-service)),
  and a call with none is answered 403
  ([troubleshooting](https://docs.cloud.google.com/run/docs/troubleshooting)).
  The same program needs none on kind, so the file's header names the services
  that ask for one. Nothing adds the token for the program yet.

**The module is its operator's.** It declares the region, the subnetwork and the
project's number as variables, where the files need them: each header lists what
its own asks for. *(Since 2027-01-01 the number is looked up: below.)* The
provider and its release, the secrets, scaling, domains, when a job runs and
whether Terraform may delete a service are the operator's too. So is a bundle
that they describe themselves, in one of two ways:

- its row names their file, which is kept, in the same directory. There its
  service is called `google_cloud_run_v2_service.<bundle>`, which is what the
  others refer to;
- its row names no file. Then it is made by another configuration, before this
  one is applied, and `cluster lower` says that it wrote none for it.

*Amended 2027-01-01:* **the project's number is looked up, and is no variable.**
A file that has it in an address reads its project (`data "google_project"`), as
Google's sample for [an IAM
condition](https://docs.cloud.google.com/sql/docs/postgres/iam-conditions) does.
So there is one thing less to give, and to get wrong. And the plan shows whose
number it is, so `inspect` finds which service such an address is of before the
first apply ([ADR-0074](0074-the-graph-is-derived-cluster-toml-holds-intent.md)
§4): of the two of `test/e2e/lowered-cloud-run` that call each other, it finds
both connections and both variables in the first plan.

- *What it takes:* the right `resourcemanager.projects.get`, which Cloud Run's
  Admin and Developer roles have
  ([roles](https://docs.cloud.google.com/run/docs/reference/iam/roles)), and the
  Cloud Resource Manager API. The provider also asks who pays for the project.
  That takes the same right
  ([getBillingInfo](https://docs.cloud.google.com/billing/docs/reference/rest/v1/projects/getBillingInfo)).
  Where the Cloud Billing API is not enabled, the provider goes on without an
  answer.
- *What it leaves* in the plan and the state: the project's ID, number, name and
  labels, the organization or folder it is in, and its billing account. None of
  it is a credential.

*Amended 2027-01-01:* **a database that Cloud SQL runs is dialled at its address
in the operator's network.** A bundle with a connection to one
([ADR-0069](0069-declared-connections.md) §1) was refused. Google recommends
that an instance has a private address, and that a client connects to it
directly there ([choosing how to
connect](https://docs.cloud.google.com/sql/docs/postgres/connect-overview)). So
the program dials a host and a port, as it does on kind, where the database is a
container: `${CLOISTER_CONNECTION_HOST_orders-db}` and the other forms mean the
same in both, whatever driver reads them.

- *Its operator writes the address*, once for each instance, in a file of their
  own:

  ```hcl
  locals {
    cloud_sql_hosts = {
      "example-project:us-central1:orders" = google_sql_database_instance.orders.private_ip_address
    }
  }
  ```

  The module may make the instance, as here, or look it up. The entry may also
  be the address of a Private Service Connect endpoint, or a name that the
  network answers. It is a local value, since no variable of the module can
  refer to what the module makes. Where it is missing, OpenTofu and Terraform
  refuse the plan and say which it is.
- *The way there* is by a subnetwork of that network, which the operator names
  as they do for a call from inside. What goes to a public address does not take
  it (`PRIVATE_RANGES_ONLY`), unless the bundle also calls a service that is
  reached from inside alone.
- *Nothing is granted on the instance.* The role that Google has for connections
  is "Not required for accessing an instance using IP addresses"
  ([roles](https://docs.cloud.google.com/sql/docs/postgres/iam-roles)). The
  database asks who connects: "you must authenticate as a database user"
  ([overview](https://docs.cloud.google.com/sql/docs/postgres/connect-overview)).
  A password for that is a secret of the bundle's. Nothing in the file encrypts
  the connection either: of a direct one, "you're responsible for configuring
  the SSL/TLS settings" (the same page).
- *`inspect` finds the connection by that address*: on a first plan where the
  instance is looked up, and once it is applied where the module makes it. An
  endpoint's address or a name is `unknown`, unless the instance shows that name
  as its own. An instance with a public address alone has an empty private one,
  and the texts that hold it are `contradicted`.

*Amended 2027-01-02:* **a service that cloister does not place is called at its
deterministic URL.** A bundle with a connection to one
([ADR-0069](0069-declared-connections.md) §1) was refused. `cluster.toml` names
it by its name, its region and its project, which are what that URL is made of.
So its caller's file has the URL, as it has the one of a bundle that is
described elsewhere.

- *The number of its project* is in the URL. Where `cluster.toml` has the
  number, it is in the text, and nothing is looked up. Where it has the
  project's ID, the file looks that project up, which takes the right
  `resourcemanager.projects.get` there. Who plans a module may have none on
  another team's project. So the header says that the number will do.
- *Who may call it* is for its owner to say. It is no resource of this module,
  so the file grants nothing on it. The header names the role and the account,
  for its owner to grant.
- *How a call is to come* is not in `cluster.toml` either. A service whose
  ingress is internal takes only what comes by a network that it counts as its
  own, and which ones those are depends on its project
  ([ingress](https://docs.cloud.google.com/run/docs/securing/ingress)). So the
  file chooses no network, and its header says what a call of such a service
  needs. Where the inputs show the ingress, `inspect` says whether the call gets
  there ([ADR-0074](0074-the-graph-is-derived-cluster-toml-holds-intent.md) §4).
- *`inspect` finds the connection in the first plan*, since the plan shows whose
  number it is, or `cluster.toml` has it.
- *Tried on 2027-01-02* with the same four pairs of a tool and a provider
  (below). Two bundles of the example call one such service, and name its
  project each in one of the two ways. Both are given one address, and `inspect`
  finds both connections in the first plan. Where the stand-in refuses to show
  the other project, the plan stops and says which lookup it was.

**What the file cannot give is refused by name:** a bundle that names a Worker,
since a workerd dials its peers by plain HTTP; a connection to a bundle placed
otherwise; a port that speaks no HTTP, more ports than one, or none; a local
build, which no registry has; a name that Google does not take; a variable that
Cloud Run sets itself, except a `PORT` that says the port it will; an empty
argument, which the provider leaves out; and a text that is not in Unicode's
composed form (NFC), which Terraform changes to it. A state, the workspace, an
instance for each tenant and a `loopbackOnly` port were refused there already.

**The strength of its edges stays `none`** (§3). The file is its operator's once
it is written, and a plan that grants the role to one caller does not show that
nobody else has it (ADR-0074 §4).

**Tried on 2027-01-01, with no Google Cloud project.**
`test/e2e/lowered-cloud-run` has six services and two jobs. One service is made
elsewhere, two call each other, one has a database that Cloud SQL runs, and a
job's arguments are the strings that a shell, YAML or Terraform reads as
something else. OpenTofu 1.10.7 and Terraform 1.17.3, each with releases 6.50.0
and 8.12.0 of the provider, applied what was written of it to a stand-in for
Google's API. Each made everything in one apply, and a second plan had nothing
to change. The API was sent what `cluster.toml` declares: each argument,
variable, limit, port and secret, the network that each leaves by, and the
grants that its connections and secrets call for and no other, each before the
service that needs it. This shows what Google is asked for, and not what Google
makes of it.

`cli/test/cluster/emit-cloud-run.test.mjs` holds each part of the file and each
refusal, and has a row for every field that a bundle can declare. CI's
`lowered-cloud-run` job applies the example on every pull request, with
OpenTofu.

**Not built yet:**

- what sends the ID token for a program that does not. Google has it for two
  services, in preview, as an [express
  link](https://docs.cloud.google.com/run/docs/configuring/express-links), and
  release 8.12.0 of the provider has no resource for one. A part of cloister's
  would hold a credential beside the program, which is for
  [ADR-0082](0082-one-credential-injection-applied-by-the-vault-as-declared.md)'s
  boundary to decide;
- a connection to a service that cloister does not place *(built since
  2027-01-02: above)*, or to a database of Cloud SQL's that has a public address
  alone. Cloud Run reaches that one by a socket in the program's container
  ([connect from Cloud
  Run](https://docs.cloud.google.com/sql/docs/postgres/connect-run)), which has
  a path and no host;
- a state, and a program that is a Worker.

Rejected:

- **The YAML that `gcloud run services replace` takes.** It describes one
  service. Its account and its grants would be commands beside it, and each
  address a text that is known once the other service is there.
- **Ask the provider for the region** (`google_client_config`). It gives it, and
  the plan then holds the access token that it was made with.
- **Look a database up in the written file**, as the project is. The plan that
  makes the instance could not read it, and nothing in `cluster.toml` says which
  of its addresses the program's network reaches.
- **Look the other team's service up in the written file.**
  `data "google_cloud_run_v2_service"` gives its address and its ingress. It
  also puts the whole of its description in the plan and the state, with the
  text of each variable that its program is given, and who plans would need the
  right to read that.
- **Leave the invoker check off for a service that is reached from inside**, so
  that no token is needed. Every workload of that network could call it.
- **Refuse two bundles that call each other.** They run on Kubernetes, and their
  addresses here can be predicted.

### 3. Channel strength is a property of the placement, and it is ordered

```
capability  ⊐  policy  ⊐  none
```

| Strength | Meaning of "no declared edge" | Placements |
|---|---|---|
| `capability` | the workload holds nothing to dial | `workerd` (bindings), `microvm` with hijacking off (§6 vsock only) |
| `policy` | a reachable peer is refused | `kubernetes` (NetworkPolicy; kind ≥ v0.24 enforces it), `cloudRun` (IAM invoker + ingress), `microvm` with hijacking on |
| `none` | nothing enforces it | `knative` (§2 amendment), and any placement without an enforcing mechanism (e.g. a CNI that ignores NetworkPolicy) |

*Since [ADR-0089](0089-workerd-is-a-runtime-inside-a-placed-bundle.md) §4,
`workerd` is not a row of this table. An edge between two Workers of one
host is `capability` where the rail that ADR names holds the host's config
to it (`lint:bundle-isolation` Inv 19) and the host's command line opens
nothing beside the config. An edge to the host's own Worker is `none`: its
sockets serve it. Any other edge with a Worker end has the strength of its
hosts' placements, and is `none` where what the host's process runs and
opens does not show it carries the edge for the declaring Worker alone (§4,
amended 2026-12-08).*

The strength of an edge is the **meet** of its two ends' placements, in the
same lattice style as [ADR-0068](0068-confinement-is-a-lattice.md). A bundle
or connection may declare a minimum:

```toml
[[connections]]
from = "orders"
name = "payments"
minStrength = "capability"
```

A minimum the resolved placements cannot meet **fails the build by name**. A
warning would not do: "this holds the payments credential, so it must not
share a network" is exactly the claim that otherwise erodes silently when
someone moves a bundle into kind for convenience.

**Amendment (2026-11-20): strength measures reachability, not the boundary
it is enforced by.** A reader of the graph asked why a connection between two
compose containers and one between two microVMs both read `capability`, when
containers share the host's kernel and microVMs do not. Both are
`capability` because the question strength answers is the same in both: does
a bundle that is not the declared caller hold anything to dial? In both, it
does not. What strength does **not** say is what that answer rests on:

| Placement | The answer holds as long as |
|---|---|
| `microvm` | the hypervisor holds: each guest has its own kernel |
| `compose` | the host kernel holds: every container shares it, so a kernel escape from any container on the host reaches every socket and network |
| `workerd` | the V8 isolate and workerd hold |
| `kubernetes`, `knative` | the node's kernel and the CNI hold |

*Since [ADR-0089](0089-workerd-is-a-runtime-inside-a-placed-bundle.md) §4,
the `workerd` row is a layer, not a peer of the others: a Worker's isolate
sits inside its host's boundary, which is one of the other rows.*

That is a second axis, the isolation boundary, and it is not folded into
strength: an ordering that ranked `compose` below `microvm` would also have to
rank `kubernetes` against `workerd`, and no single order does. It is stated
here and in the architecture table instead, so `capability` is never read as
"as strong as a microVM".

A declaration that needs the stronger boundary (a bundle holding a credential
that must not share a kernel with untrusted code) has no field to say so yet.
One would be a floor on the boundary, beside `minStrength`. It is added when
a real cluster needs it, not before.

**Socket hijacking is a strength downgrade, not a free switch.** It moves a
microVM from `capability` to `policy`, because the guest then uses the host
network filtered by a port map. It stays off by default, as LLO agreed, and it
is an operator decision outside the plan (the host runtime's existing rule).

**Amendment (2026-12-08): every edge into a bundle a microvm bundle dials is
`none`.** A microvm bundle reaches a kubernetes bundle from the host, through
LLO's broker, at the node port the target's Service publishes (§4,
[ADR-0072](0072-placements-are-realizers.md) §4). The rail read that edge as
the meet of its ends, `policy`, and every other edge into the target as
`policy` too. Neither held:

- **On the bridged port, every source is admitted.** A caller through a node
  port has no pod to select, so the NetworkPolicy `cluster k8s` writes for the
  bridge has no `from`, and an ingress rule with none "matches all sources"
  (`NetworkPolicyIngressRule`, `networking/v1` in `k8s.io/api`, read at
  v0.37.3). Any pod in the cluster reaches that port.
- **The target's other ports are published as well.** It has one Service, and
  each port of a NodePort Service has a node port, "the port on each node on
  which this service is exposed" (`ServicePort`, `core/v1`). NetworkPolicy
  admits what comes from "the pod's local node" (`NetworkPolicySpec.ingress`),
  and the API promises a caller through a node port its own address only under
  `externalTrafficPolicy: Local` (`ServiceSpec`), which `cluster.toml` does not
  state. *(Since 2026-12-31 the dialled port may have a Service of its own, and
  one that publishes the others is refused: below.)*

So every edge into such a bundle is `none`, and a `minStrength` above that fails
the build with this reason. *(Since 2026-12-31 every edge into the dialled port
is, and one into another port is held: below.)* One function gives each edge
between two placed bundles its strength, `strengthsIn`
(`cli/lib/cluster/connections.mjs`), and the parser's floor, `cluster graph` and
`cluster k8s` all read it. The header `cluster lower` writes on the bundle's
manifest says so, and says the node port is the operator's to write there (§2:
no `cluster.toml` field states it).

The same bound is what `policy` rests on for every other kubernetes bundle: it
holds for a caller inside the cluster's network. So on a bundle no microvm
bundle dials, `cluster k8s` refuses a Service that publishes its ports outside
it: type `NodePort`, "exposed on one port of every node" (`ServiceType`,
`core/v1`); type `LoadBalancer`, which "builds on NodePort"
(`ServiceSpec.type`); and any `externalIPs`, addresses "for which nodes in the
cluster will also accept traffic for this service" (`ServiceSpec`). *(Since
2026-12-31 on any bundle, unless each of its ports has `expose = "edge"` or is
one a microvm bundle dials: below. One with `externalIPs` is refused on any:
ADR-0078 §15.)* On every kubernetes bundle it refuses type
`ExternalName`, which "consists of only a reference to an external name", with
"no exposing or proxying of any pods involved" (`ServiceType`), so a caller that
dials it never reaches the bundle's pods, and a type the API does not define.

The kind job runs one bridged edge (`test/e2e/lowered-kind/cluster.toml`). Its
microvm end is declared and not started, and a dial from the host stands in
for the broker. The node port the operator wrote is published on `127.0.0.1`
by `kind.conf`, the dial through it reaches the pod, and a pod with no
declared connection reaches the bundle too, as `none` says.

**A pod on its node's network is refused too.** `cluster k8s` reads the pod
template of each workload in a bundle's manifest, of the kinds it knows
(`WORKLOADS`, `cli/lib/cluster/manifest-pods.mjs`):

- A pod with `hostNetwork` uses "the host's network namespace" (`PodSpec`,
  `core/v1`). What it sends comes from its node, which every NetworkPolicy
  admits, so it reaches every pod on that node, whatever was declared, and it
  serves on the node's addresses. It is refused in every bundle, kubernetes or
  knative, whether a microvm bundle dials it or not. Knative admits one behind
  its `kubernetes.podspec-hostnetwork` flag.
- A container port with a `hostPort`, a port "to expose on the host"
  (`ContainerPort`), is refused where a node port is: on a kubernetes bundle
  no microvm bundle dials. *(Since 2026-12-31 on any, unless its port has
  `expose = "edge"` or is one a microvm bundle dials: below.)* Knative refuses
  one itself (`ContainerPortMask` in knative/serving's
  `pkg/apis/serving/fieldmask.go`, read at knative-v1.24.0).

`policy` still rests on two things `cluster k8s` does not read. Only the
platform runs in a node's network namespace (the network plugin's and
kube-proxy's own pods do), because a pod there is the node to NetworkPolicy.
And a workload of a kind it does not know has pods it does not read.
*Amended 2026-12-31:* the Namespace that `cluster k8s` writes has the API server
refuse a pod there that asks for its node's network, whatever made it
([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §12).

**Amendment (2026-12-08): an edge to a Service cloister does not place is
`none`.** Strength is a property of the target: can something that is not a
declared caller reach it? A Service named by a `kubernetesService` target
([ADR-0069](0069-declared-connections.md) §1, amendment of the same date) is in
a namespace cloister places nothing in, and cloister writes a NetworkPolicy
only in a namespace it places a bundle in. What admits a caller there is a
policy `cluster.toml` does not state, so cloister cannot say the edge is
`policy`, and it is `none` whatever the cluster holds. A `minStrength`
above `none` fails the build with that reason, and `cluster graph` gives
the same one. The kind job holds it: a pod with no declared connection
reaches the Service. *Amended 2027-01-01:* an edge to a database that Cloud SQL
runs is `none` by the same rule. What admits a caller there is a setting in
Google Cloud ([ADR-0069](0069-declared-connections.md) §1, amendment of that
date). *Amended 2027-01-02:* so is one to a service on Cloud Run that cloister
does not place (the same section, amendment of that date).

**Amendment (2026-12-30): a manifest's own policies are held to `cluster.toml`,
and a port with `expose = "edge"` is the manifest's to open.** The
NetworkPolicies that select a pod add up. The pod takes a call that "matches at
least one ingress rule across all of the NetworkPolicy objects whose podSelector
matches the pod" (`NetworkPolicySpec.ingress`, `networking/v1`), so what holds
an edge at `policy` is every policy in the bundle's namespace, and those in its
manifest are the operator's. `cluster k8s` copied these unread. It also refused
`edge` on a bundle placed `kubernetes`, so `cluster.toml` had no way to say that
a caller which is no bundle reaches one, an ingress controller or a metrics
scraper.

`cluster k8s` now reads each NetworkPolicy of a `kubernetes` bundle's manifest,
and holds each of its rules on callers to the declaration
(`cli/lib/cluster/manifest-policies.mjs`). A rule may admit:

- the bundle's own pods, which call one another whatever it says (§4, amendments
  of 2026-12-30);
- the pods of a bundle that declares a connection into this one, at the port the
  connection reaches, as the policy cloister writes does;
- any caller, at a port that callers of any kind reach: one with
  `expose = "edge"` ([ADR-0069](0069-declared-connections.md) §2), or one a
  microvm bundle dials through a node port (above).

Any other rule is refused by name, with whom it admits, at which port, and what
to declare: a connection where the caller is a bundle, and `expose = "edge"` on
the port where it is not. So a port `cluster.toml` does not declare is reached
by the bundle's own pods alone. A rule for UDP or SCTP is refused too: a
declared port is a TCP port ([ADR-0075](0075-one-graph.md) §9), so nothing in
`cluster.toml` could name its callers. A policy that has no rule on callers
admits nobody, and is taken as it is.

A `kubernetes` bundle may have a port with `expose = "edge"`, and it is the
manifest that opens it:

- **The manifest says who reaches it.** `cluster k8s` admits the declared
  callers, and writes no rule for any other. A rule of its own that admitted
  every source could not be narrowed, since an operator's policy beside it only
  adds. `cluster lower` writes that rule in the manifest instead, in a policy
  `<bundle>-edge`, and the file's header says that it is the operator's to
  narrow, and that what brings a caller in from outside the cluster is theirs to
  add.
- **Every edge into it is `none`**, whoever dials: what admits a caller there is
  a policy `cluster.toml` does not state, as at a Service cloister does not
  place (above). The bundle's other ports keep `policy`.
- **`cluster k8s` says whom the manifest admits there.** Each caller besides the
  declared ones is a note, `evidenced`. A port at which it admits none is an
  `unknown` one, since a policy applied apart from the manifest may admit some,
  so `--fail-on unknown` refuses it.
- **Its Service may publish it.** A Service publishes every port it has or none.
  So on a bundle no microvm bundle dials, type `NodePort` or `LoadBalancer`, or
  `externalIPs`, is taken where each port of the Service has `expose = "edge"`,
  and a container's `hostPort` where its port is one of those. *(Since
  2026-12-31 that is asked of each Service a manifest holds, and in each pod
  (§2), and of a bundle that a microvm bundle dials too: below. One with
  `externalIPs` is refused: ADR-0078 §15.)* `kind.conf`
  publishes the node port that the Service states for such a port on the host's
  loopback, as it does the one a microvm bundle dials.
- **One port of the pods has one `expose`.** A Service that sends an `edge` port
  and another to the same port of its pods is refused: whoever reaches the first
  reaches the second.

A policy that `cluster k8s` wrote, which its label says, or that has the name of
one it writes for the bundle, is refused in a manifest. An export of what a
cluster holds has them, and they say what `cluster.toml` declared when they were
written.

On a `knative` bundle a policy on callers is held to nothing: no edge into one
is held (§2, amendment of 2026-11-18), and a policy that selects its pods can
only leave fewer callers.

So `policy` rests on a third thing `cluster k8s` does not read, beside the two
above: a policy applied apart from the manifest, or one of another kind, which
some network plugins define.

The kind job holds it (`front`, in `test/e2e/lowered-kind/cluster.toml`). A pod
that is no bundle's reaches the `edge` port, and so does the host at the node
port `kind.conf` publishes. The same pod is refused a second port the process
listens on, which `cluster.toml` does not declare. Once the operator narrows the
policy to one namespace, its pods reach the port and the first pod is refused
it.

**Amendment (2026-12-31, `cloister-ca2582`): an edge into another port of a
bundle a microvm bundle dials is held.** Every edge into such a bundle was
`none` (amendment of 2026-12-08), since the one Service that published the
dialled port published the bundle's others too. So one guest's connection took
the hold from every other caller's. A manifest may hold several Services now
(§2, amendment of the same date), and the dialled port gets one of its own.

- **A port is reached from outside the cluster's network where `cluster.toml`
  says so:** by `expose = "edge"`, or by the connection of a microvm bundle,
  which dials it through a node port. An edge into such a port is `none`. One
  into any other port of the bundle has the strength its two ends give, as if
  there were no such port. `strengthsIn` reads that of the port, for the
  parser's floor and for `cluster graph` alike.
- **`cluster k8s` holds every bundle's manifest to it.** A Service of type
  `NodePort` or `LoadBalancer`, or with `externalIPs` *(refused since ADR-0078
  §15, of the same date)*, is taken where each of its ports goes to a port that
  is reached from there, and a container's `hostPort` where its port is one. A
  manifest that publishes another port with
  the dialled one was taken before, and is refused now. So is one in which the
  dialled port and another go to one port of the pods, as for an `edge` one. The
  first refusal asks for a second Service *after* the one that has both.
  `kubectl apply` takes a file's objects in order, and the API refuses a node
  port that another Service still has, so the other way round needs a second
  apply (tried on 2026-12-31).
- **`cluster lower` says what to add.** Where the bundle has a port that nobody
  outside the cluster is declared to reach, the header of its manifest asks for
  a second Service, of `type: NodePort`, for the dialled port alone. Where it
  has none, the one Service gets the node port, as before.

Rejected: to go on taking a Service that publishes every port, with a note.
Which edges are held would then follow from the manifest, which neither the
parser's floor nor `cluster graph` reads. And whether a policy holds a port that
is published is the network's to decide. On a kind cluster (0.33.0, on
2026-12-31) a pod saw a caller through its own node's port as that node, which
NetworkPolicy always admits. That cluster's network refused the call all the
same, and nothing in the API promises that another does.

`cli/test/cluster/manifest-services.test.mjs` follows the header, and works out
who gets through to each port with every policy in force. The kind job holds it
on a cluster (`published`, in `test/e2e/lowered-kind/cluster.toml`). The host
and a pod that is no bundle's reach the port that `vm` dials. The bundle's
second port is reached by its declared caller, and that pod is refused it.

### 4. Each placement lowers edges to its native mechanism

| Placement | An edge becomes |
|---|---|
| `workerd` | a service binding |
| `microvm` | a confinement/v1 §6 grant carried in the attested document, plus the guest-loopback address LLO's guest init presents (mapping computed by cloister's emitter, committed in the digest — ADR-0046 Q7) |
| `kubernetes` | a Service DNS name in the env overlay, plus a NetworkPolicy allowing only declared edges |
| `cloudRun` | the target service URL in env, plus a `roles/run.invoker` binding the operator's terraform applies (cloister emits it, does not apply it) |
| constructed ↔ forwarded | two host-side channels joined on the host by LLO's broker (e2c5ce). Never a direct path. |

*Since [ADR-0089](0089-workerd-is-a-runtime-inside-a-placed-bundle.md), the
`workerd` row is about the source, not about a placement: an edge whose
source is a Worker is a service binding in its host's config, wherever the
host is placed. What the binding targets, and what holds the edge, is that
ADR's §4.*

*Since 2027-01-01 `cluster lower` writes the `cloudRun` row, for an edge between
two bundles placed there (§2, amendment of that date).*

**Amendment (2026-12-08): `cluster k8s` writes how its directories are run.**
It printed one `kubectl apply -n <namespace> -f <directory>` line for each
bundle, and left the rest to the reader: which cluster, and that each
directory goes in the namespace its line names. The kind job restated that
in a loop of its own, which applied each directory in a namespace named after
it. That is true of a kubernetes bundle, and not of a Knative Service in a
namespace of another name. Two files are now written at the root of `--out`,
and cloister runs neither (forwarded means forwarded, Out of scope).

1. **`apply.sh` applies every directory, each in the namespace its printed
   line names**, in the order the lines are printed, and stops at the first
   apply that fails. It is POSIX sh, and finds the directories beside itself
   from any working directory. Its arguments are given to every
   `kubectl apply`, ahead of the script's own `-n`
   (`sh apply.sh --context kind-cloister`). So a namespace written for a
   directory stands against a `-n` among them: `-n` is a pflag string flag
   (`StringVarP` in `config_flags.go` of `k8s.io/cli-runtime`, read at
   v0.37.3), pflag sets a flag again each time it is given, and a string
   flag's new value replaces the old (`FlagSet.Set` and `stringValue.Set`,
   read at pflag v1.0.10, the version cli-runtime v0.37.3 requires). A
   Knative Service whose manifest states no namespace keeps a line with none,
   and goes in the namespace kubectl is using. Every path and namespace is
   written as a shell word.
2. **`kind.conf` is a kind cluster the directories can be applied to.** It
   has one control-plane node, and one `extraPortMappings` entry for each node
   port a microvm bundle dials across the bridge
   ([ADR-0072](0072-placements-are-realizers.md) §4), published at
   `127.0.0.1` on the same port, TCP. That is what the line printed for a
   bridged edge already said the cluster must do. kind reads an empty
   `listenAddress` as `0.0.0.0`, so the address is written. The file holds
   kind's own fields and no others. kind v0.33.0 reads only
   `kind.x-k8s.io/v1alpha4` `Cluster`, decodes it with unknown fields refused
   (`KnownFields(true)`, `pkg/internal/apis/config/encoding/load.go`), and
   refuses a port mapped twice for one address and protocol
   (`validatePortMappings`), so a port two connections reach is written once.
   Comments list the connections each port serves. A name is written there as
   a JSON string with every character outside printable ASCII escaped. kind's
   YAML parser ends a line, and the comment with it, at NEL, LS and PS as well
   as CR and LF (`is_break` in `go.yaml.in/yaml/v3`, read at v3.0.4), and JSON
   escapes none of those three.
3. **The cluster is named on the command line, not in the file.** The printed
   lines are `kind create cluster --name cloister --config <out>/kind.conf`
   and `sh <out>/apply.sh --context kind-cloister`. kind takes a cluster's
   name from `--name`, else from `KIND_CLUSTER_NAME`, else from the config
   (`OverrideDefaultName`, `pkg/internal/cli/override.go`), and writes the
   context `kind-<name>`. A name in the file would give way to an environment
   variable that the context on the second line knows nothing of.
4. **Neither file has a name kubectl reads in a directory.**
   `kubectl apply -f <out>` would read a `kind.yaml` as a manifest and refuse
   it, and so would a tool that applies every YAML file under a directory.
   kind reads `--config` from any path, whatever its extension (`os.ReadFile`
   in the same `load.go`).
5. **What cloister cannot know is printed, not written.** Which images the
   cluster must be given: `dolt-grpc-demo:dev` is a local build and
   `dolthub/dolt-sql-server` is pulled from Docker Hub, and neither names a
   registry, so a `kind load` line would be a guess. Knative Serving, which is
   installed after the cluster is created and before anything is applied, gets
   a line that names the knative bundles. When a NetworkPolicy is written, the
   lines say it is enforced from kind 0.24 with kind's own node image: kind's
   default network plugin is granted list and watch on `networkpolicies` from
   v0.24.0, not in v0.23.0 (`pkg/build/nodeimage/const_cni.go`), and its
   manifest is built into the node image. *Amended 2026-12-30:* the lines say
   kind 0.32, since an older one lets a pod call the node it runs on, whatever a
   policy says (the last amendment below).
6. **A bundle placed `kubernetes` or `knative` is named with a DNS label.**
   Its name is a directory under `--out`, a line of `apply.sh`, and the name
   `cluster lower` gives its workload. It was held to a DNS label only as a
   channel end, so a bundle with no port and no connection could be named
   `../x`, and its directory was written outside `--out`. `toml-to-cluster`
   now refuses the name, and the writer refuses any path outside `--out`
   before it writes anything. *Amended 2026-12-30:* every bundle is named with
   one, whatever runs it
   ([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §7).

Not done, and why. A `kustomization.yaml` in each directory:
`kubectl apply -f <directory>` reads every `.json`, `.yaml` and `.yml` file
there as a manifest, that one too, and only `-k` runs Kustomize
(`ExpandPathsToFileVisitors`, cli-runtime v0.37.3). One script that also
creates the cluster: Knative is installed in between, and the operator may
already have a cluster. A cluster named after `cluster.toml`: point 3.

`cli/test/cluster/k8s-run.test.mjs` runs `apply.sh` under sh against a
kubectl that records its arguments, started four ways and through a path with
a space and a quote, and parses `kind.conf` with names that hold each of those
line breaks. The kind job creates the cluster of each scenario from
`kind.conf` and applies with `apply.sh`, and
`cli/test/cluster/lower.test.mjs` holds `dev/lowered-kind.sh` to both.

Nothing here is open now. A knative bundle's directory is applied in the
namespace its Knative Service states. Since 2026-12-09 `cluster k8s` refuses a
namespaced object in the bundle's files that states another namespace, which
kubectl would refuse, and another Knative Service there unless it is another
knative bundle's, exactly as that bundle's manifest defines it, and lands in
one namespace from each directory that copies it. A Service's name must start
with a letter: since 2026-12-09 `cluster lower` refuses a bundle whose name
does not where it writes a Service named after it,
[ADR-0074](0074-the-graph-is-derived-cluster-toml-holds-intent.md) §7. The
port mapping has run on a cluster since the §3 amendment of 2026-12-08, which
decides what admits a bridged edge on the cluster side.

**Amendment (2026-12-30): what a bundle's pods may call is held at their own
end.** `cluster k8s` wrote policies on who may call a bundle, and none on what
its pods may call. Between two kubernetes bundles that is enough. It holds
nothing where the other end has no policy of cloister's: a host outside the
cluster, a Service cloister does not place, a Knative Service. Every bundle
reached all three, whatever it declared.

A bundle declares since the same date that it calls hosts outside the cluster
([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §10).
So `cluster k8s` writes one more NetworkPolicy for each bundle that does not,
`cloister-calls-<bundle>`. It selects every pod of a kubernetes bundle's
namespace, which is its own, and the pods of a knative bundle's Service, whose
namespace may hold others. They may call:

| What | Why it is no narrower |
|---|---|
| the bundle's own pods, for a kubernetes bundle | No connection declares a call inside a bundle. The default deny refuses it all the same, until a policy of the operator's admits it. *Amended 2026-12-30:* it admits it, by the last amendment below |
| every pod of each namespace a connection reaches | In another bundle's namespace, the policies on its callers say which pods, and at which port. In the namespace of a Service cloister does not place, nothing of cloister's does, and cloister reads neither the Service's selector nor its pods' port |
| every pod of the cluster, when a connection reaches a knative bundle | Knative's ingress answers that call. Which one is installed, and in which namespace, is the cluster's own |
| port 53 of any address, over UDP and TCP | A cluster's name server may be no pod. On some GKE clusters it answers at 169.254.20.10 or 169.254.169.254 (docs.cloud.google.com, read 2026-12-30) |

Every other address is refused.

**An address that is no pod's is outside.** The cluster's API server, a node, a
pod on its node's network and a cloud's metadata server each have one, so a
bundle that calls any of them declares `outside = "any"`, as one that calls a
company's API does. A connection to the API server's own Service, `kubernetes`
in namespace `default`, is refused when `cluster.toml` is parsed if the bundle
that dials it does not: the policy would admit the namespace, and the call would
fail. A call to a declared Service whose endpoints are no pods of its own
namespace, one of type `ExternalName` for example, fails the same way without
it. Cloister does not read that Service, so it does not say so.

*Amended 2026-12-31:* a bundle's pods hold a token for the API server only where
the bundle declares that connection, and a manifest that gives them one
evidences it
([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §14).

**What holds a policy is the cluster's network, and some let a pod call the node
it runs on.** kind's does before 0.32. On each release from 0.24.0 to 0.31.0 a
pod held by this policy reached its own node's kubelet, a pod on that node's
network, and the API server where it runs on that node. On 0.32.0 and 0.33.0 it
reached none of them. Every release refused it a host outside and the other node
(each tried on 2026-12-30, on a cluster of two nodes).

**A bundle that declares `outside = "any"` is given the same object, with a
selector no pod matches**, so it holds none. `kubectl apply` removes no object it
is no longer given. With nothing written, a bundle that comes to declare it
would go on being held by the policy an earlier run wrote.

**It is one object for a bundle, not one for each connection**, for the same
reason. A connection taken out of `cluster.toml` is refused as soon as its
caller's directory is applied again, though the policy that admits it at the
other end stays on the cluster until somebody deletes it. *Amended 2026-12-30:*
that one is replaced as well, by the amendment below.

**What was `none` stays `none`.** An undeclared bundle is now refused, at its own
end, a Knative Service, a Service cloister does not place and a port a microvm
bundle dials. Strength is about the target (§3), and a pod that is no bundle's
still reaches each of them.

**What a cluster adds to a pod is held with it.** The policy selects pods, so it
holds a service mesh's sidecar too, and what that calls is in no `cluster.toml`.
So is a call to a name server whose pods listen at another port than 53, since
the port a policy names is the pod's. The operator admits either by a policy of
their own, in a file the placement row lists in `extraManifests`, or applied
apart: the policies that select a pod add up. *Amended 2026-12-30:* the operator
declares either as a connection, by the last amendment below.

Rejected:

- **Admit every pod of the cluster to every bundle.** That is one rule for all of
  them. It leaves an undeclared bundle every Service that no policy of
  cloister's holds, and a bundle reaches only the channels its declaration grants
  ([ADR-0081](0081-cloister-is-a-core-drivers-and-features.md) §2).
- **Admit everything to a bundle that calls hosts outside.** Policies add up, so
  this one would undo a narrower one the operator has written on the same pods.
- **Name the cluster's name server**, by its pods' labels or by its address.
  Neither is the same on every cluster.

`cli/test/cluster/pod-calls.test.mjs` holds the objects, and works out from them,
by the rules the API gives (`kubectl explain networkpolicy.spec`), which of 24
calls go through. The kind jobs make such calls on a cluster, from bundles and
from a pod that is no bundle's (`dev/lowered-kind.sh`). Of those they see
refused, seven went through over the code before this amendment (tried on
2026-12-30).

**Amendment (2026-12-30): who may call a bundle is one policy too.** `cluster
k8s` wrote a NetworkPolicy for each connection into a kubernetes bundle, and
named it for the connection: `cloister-allow-<from>-<name>`, or
`cloister-bridge-<from>-<name>` for one a microvm bundle declares. Three things
came of that, each seen on a kind cluster on 2026-12-30:

- A connection taken out of `cluster.toml` went on being admitted at the bundle
  it had reached, since `kubectl apply` removes no object it is no longer given.
- Two connections could be given one name. Bundle `a`'s connection `b-c` and
  bundle `a-b`'s connection `c` were both `cloister-allow-a-b-c`, so the second
  policy replaced the first, and `a`'s call was refused.
- A connection may have a name that Kubernetes takes in no object's name. One
  called `Orders DB_1` stopped `apply.sh`.

So who may call a bundle is one object, `cloister-admits-<bundle>`, as what its
pods may call is. It selects the pods the bundle's Service does, or every pod of
the namespace where the bundle has no Service. *(Since 2026-12-31, those of each
Service that presents a declared port, or every pod where the bundle exposes
none: §2.)* It has a rule for each connection
into the bundle, and is written with none where nothing connects. So applying a
bundle's directory replaces the one before: what is declared no more is refused,
and nothing has to be deleted.

- A rule has no name of its own, so the annotation `cloister.art/admits` says
  which connection each is for, in their order.
- Every policy says by its labels which cluster.toml, env and bundle it is written
  for (`cloister.art/cluster`, `cloister.art/env`, `cloister.art/bundle`). What
  is left on a cluster is found by them
  ([ADR-0071](0071-who-owns-a-running-workload.md), amended 2026-12-30).
- The default deny is still an object of its own. It selects every pod of the
  namespace, and this one the Service's alone.

Nothing replaces the policies an earlier `cluster k8s` wrote for a connection, so
an operator deletes those, once.

Rejected:

- **Delete what is declared no more when the directories are applied.** Only the
  cluster knows what an earlier run wrote, so `apply.sh` would have to ask it. A
  directory is also applied by hand, or by what syncs a cluster from a
  repository. An object that replaces the one before asks nothing of whoever
  applies it.
- **A name for each connection that no two share**, from a digest of it for
  example. That ends the second and the third, and not the first.
- **One object for both directions**, since a NetworkPolicy may say who calls its
  pods and what they call. The two select different pods: a caller is admitted to
  the Service's, and every pod of the bundle's namespace is held to what the
  bundle declares.

`cli/test/cluster/pod-calls.test.mjs` works out which calls go through once the
objects of one run are applied over another's, and holds that each of two
connections whose names join alike is admitted. The kind job takes a connection
and a way out from `cluster.toml` while the cluster runs, applies what `cluster
k8s` then writes, and tries both calls again (`dev/lowered-kind.sh`). Over the
code before this amendment the first of them still went through (tried on
2026-12-30).

**Amendment (2026-12-30): a bundle placed `kubernetes` is every pod its manifest
runs.** A manifest may run more than the pods the bundle's Service selects: a Job
that prepares the database a Deployment serves, or a worker beside a web server.
`cluster k8s` holds what each of their containers dials to the bundle's
connections. Two calls that passed that check were refused on the cluster:

- one to a pod of the same bundle. `cluster.toml` cannot declare it, since the
  parser refuses a connection from a bundle to itself, and the check reads a
  bundle's own Service as no edge. The default deny refused it until the operator
  wrote a policy that admitted it;
- one that the bundle's connection declares, from a pod its Service does not
  select. The target admitted the pods the caller's Service selects, and no other.

A bundle's namespace holds its pods and no other bundle's (§2), so at both ends
of a call the namespace stands for the bundle. The default deny has one rule,
which admits every pod of its own namespace, on any port. The rule for a
connection admits every pod of the caller's. Each object keeps its name, so
applying the directories replaces the ones before.

Naming the labels of each workload in the caller's manifest would be narrower. It
would leave out the pods a controller makes for a custom resource, whose labels
no manifest states.

A knative bundle is held as before, by the label Knative puts on its Service's
pods, since its namespace may hold what is no bundle's. So a Job in its manifest
is admitted by no kubernetes bundle, and no policy says what the Job may call.
Such a Job can be a bundle of its own, placed `kubernetes`. *Amended
2026-12-30:* it has to be, by the amendment below.

The kind job starts a pod that no Service selects in the namespaces of two
bundles, and each makes one of these calls (`dev/lowered-kind.sh`). Over the code
before this amendment both were refused (tried on 2026-12-30).

**Amendment (2026-12-30): what a manifest lets its pods call is held to
`cluster.toml` too.** The policies that select a pod add up for what it calls as
well: it may make each call that a rule of any of them matches
(`NetworkPolicySpec.egress`, `networking/v1`). So a policy in an operator's
manifest could let a bundle's pods call what `cloister-calls-<bundle>` refuses
them, and the paragraph above on a service mesh said to write one.
`cluster.toml` did not say then what the bundle calls, and `cluster graph` said
that its pods were refused every address outside.

`cluster k8s` now reads each rule on what a bundle's pods may call, as it reads
those on who may call them (§3, amendment of the same date). A rule may admit
what the policy this command writes admits. Any other is refused by name, with
what to declare:

| What the rule admits | What to declare |
|---|---|
| another bundle's pods | a connection to that bundle |
| the pods of a Service cloister does not place, such as a mesh's control plane, or a name server whose pods listen at another port than 53 | a connection to that Service (`kubernetesService`) |
| an address that is no pod's | `outside = "any"` |

- **It reads each policy that may select the bundle's pods.** On a `kubernetes`
  bundle that is every one in its manifest. The namespace of a `knative` bundle
  may be another's too, so it reads the manifests of every knative bundle
  applied there. It passes over a policy whose selector asks for another value
  of a label that the bundle's own manifest gives its pods.
- **It refuses none for a bundle that declares `outside = "any"`**, since no
  policy of cloister's holds that bundle. One in its manifest narrows what its
  pods call, and then says all of it: what the connections reach and port 53
  too.
- **A policy that names the namespace a connection reaches is evidence of that
  connection**, as a container's value is (§2, amendment of 2026-12-08). When
  the cluster adds a sidecar to a pod, no value in the manifest names what that
  calls. So its connection alone is an `unknown` note, which `--fail-on unknown`
  refuses. Knative's ingress answers for a Knative Service, so no policy is
  evidence of a connection to one.

**A `knative` bundle runs its Knative Service, and no other workload.** The
policy on what its pods may call selects the Service's alone, since their
namespace may hold what is no bundle's. So no policy held a Job beside the
Service in the same manifest, and no kubernetes bundle admitted it. `cluster
k8s` refuses one now, and says to make it a bundle of its own, placed
`kubernetes`. It refuses a Knative `Configuration` or `Revision` written by
itself too, and reads the pods of either wherever a manifest has one, as it
reads a Service's. *Amended 2026-12-31:* nor may the manifest give the bundle's
program a right to run one there
([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §15).

It does not read a policy applied apart from the manifest or one of another
kind, as at the other end. Nor does it see the pods a controller makes for a
custom resource beside a Knative Service.

Rejected:

- **A note in place of a refusal.** Two files would then say what a bundle
  calls, and the graph reads one of them.
- **A policy for each other workload in a `knative` bundle's manifest**, by its
  pods' labels. The manifest of a Job or a Pod may give it none, and each
  kubernetes bundle that one calls would have to admit it by them.

`cli/test/cluster/manifest-policies.test.mjs` holds each rule it reads to the
policy this command writes for the same declaration: one is taken exactly when
that policy admits every call the rule does. On a kind cluster, over the code
before this amendment, a rule that names nobody let a bundle's pods reach a host
outside and the API server, and `cluster graph` still said that a policy refused
them both. Before the rule was applied, and once it was deleted, neither
answered (tried on 2026-12-30).

## Rails shipped with the implementation

- Every bundle resolves a placement for every declared environment.
- Every edge's strength is computed and meets its declared minimum (§3).
- Forwarded manifests parse, and every port an edge references exists in them
  with a matching `appProtocol`.
- No `cluster.toml` field duplicates a field of a forwarded workload spec.
- Hijacking on any microvm bundle is reported as `policy` strength, never as
  `capability`.

## What exists today

- The constructed `microvm` lowering of one edge works at the runtime layer:
  `cloister-bb0142` carries a §6 grant as the exact LLO-compiled document.
- The `workerd` row of §4 is built for the connections of a bundle that
  names a Worker (`workerdServiceName`): a host's own Worker, or a Worker
  inside it ([ADR-0089](0089-workerd-is-a-runtime-inside-a-placed-bundle.md)
  §2, §3), by [ADR-0075 §14](0075-one-graph.md). `cloister cluster generate`
  writes each into the config the gateway's host serves (`gateway/config.capnp`,
  [ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md)),
  as a service binding named by
  the bundle's env row. The binding targets the target's Worker when the two
  bundles have the same host (`hostOf`, `cli/lib/cluster/hosts.mjs`), and no
  placement writes anything for that edge. Otherwise it targets an external
  service, whose address the placement gives on workerd's command line.
  Every placement writes it, through one function (`hostStart`,
  [ADR-0075 §15, §18](0075-one-graph.md)): compose from the edge, the Kubernetes
  and Knative lowering as the target's Service DNS name and port, the
  microVM plan as the guest-loopback address its grant presents, and
  `task serve:local` as where each peer listens on the host. A Worker's
  connection out of its host is its host's: each placement writes for it
  what it writes for the host's own, and reads the edge as the host's
  ([ADR-0089](0089-workerd-is-a-runtime-inside-a-placed-bundle.md) §4,
  amended 2026-12-08).
- The emitter lowering from `cluster.toml` for the `microvm` row of §4 is
  built (`cloister-991e65`). `cluster.toml` declares `[[bundles.ports]]` and
  `[[connections]]` with per-env `[[connections.targets]]` rows: a
  bundle's port, a Kubernetes Service cloister does not place, a database that
  Cloud SQL runs, or a service on Cloud Run cloister does not place
  ([ADR-0069](0069-declared-connections.md) §1, amendments of 2026-12-08,
  2027-01-01 and 2027-01-02). `toml-to-cluster` checks them by name.
  `cloister runtime plan --env <name> --channel-dir <abs>` lowers a microvm
  bundle's exposed ports to §6 `bind` grants and its connections to connect
  grants, both with
  `guestPort`, on `<channel-dir>/<bundle>.<port>.sock`. The two ends of an
  edge get the same path, so separately emitted plans join with no broker. A
  `process` bundle with ports or connections is refused (guestPort is
  microVM-only), and so is a connection whose target is not a microvm bundle.
- Placements and the strength rail are built (`cloister-991e65`).
  `Bundle.placements` holds `{env, kind, manifest}` rows and
  `ConnectionSpec.minStrength` holds the floor. `toml-to-cluster` refuses the
  following by name:
  - a duplicate env;
  - an unknown kind;
  - a `microvm` row on a bundle whose `executionMode` is not `microvm`;
  - a `kubernetes` row with no manifest, or a manifest on a constructed kind;
  - a manifest path that is not relative to the cluster directory;
  - a connection end with no placement for the env, or placed a kind no
    emitter lowers (a channel end must be placed `microvm` or `kubernetes`);
  - an exposed port on a bundle with no `microvm` or `kubernetes` placement;
  - an edge whose meet is below its `minStrength`.

  The rail takes microvm as `capability` unconditionally, because socket
  hijacking is hardcoded off in the host runtime and no plan field can turn it
  on.
- The forwarded `kubernetes` row of §4 is built: `cloister cluster k8s --env
  <name> --out <dir>`. For each bundle placed `kubernetes`, it:
  - reads the rendered manifest as kubectl does, every file of it (`manifest`
    and the row's `extraManifests`; §2 amendments of 2026-12-08 and 2026-12-30);
  - requires that a Service presents each exposed port, by the same name, number
    and `appProtocol`, and that each Service selects pods (§2 amendment of
    2026-12-31);
  - copies each file of the manifest byte-for-byte, under a name kubectl
    reads in a directory, in the order to apply them;
  - adds a Namespace named after the bundle, unless the manifest declares it,
    which has the API server refuse a pod there that asks for what is its node's
    ([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md)
    §12), and refuses objects in any other namespace;
  - adds a NetworkPolicy that refuses every caller but the bundle's own pods;
  - adds one NetworkPolicy with a rule for each connection into the bundle (§4
    amendment of 2026-12-30), admitting every pod of the source's namespace, or
    the pods of its Knative Service, to the pods behind the target's Services
    that present its ports, on the `targetPort` of each, TCP;
  - adds one NetworkPolicy on what the bundle's pods may call (§4 amendment of
    2026-12-30), as it does for a bundle placed `knative`;
  - refuses a NetworkPolicy in the manifest that admits a caller `cluster.toml`
    does not declare, but for a port with `expose = "edge"` (§3 amendment of
    2026-12-30), or lets the bundle's pods call what it does not declare (§4
    amendment of 2026-12-30);
  - refuses a Service that publishes its ports outside the cluster (type
    `NodePort` or `LoadBalancer`), unless each has `expose = "edge"` or is one a
    microvm bundle dials, and type `ExternalName` or a type the API does not
    define (§3 amendments of 2026-12-08, 2026-12-30 and 2026-12-31);
  - refuses a pod with `hostNetwork` in any bundle, and a container
    `hostPort` where it refuses a node port (the same amendments);
  - refuses a pod in any bundle that asks for anything else of its node's, and a
    container that keeps a right of root's its bundle does not declare (ADR-0078
    §12);
  - refuses a pod that holds a token for the cluster's API server, or does not say
    that it holds none, unless its bundle declares a connection to that server
    (ADR-0078 §14);
  - refuses what is the whole cluster's: an object that is in no namespace, but
    for the bundle's own Namespace, and an address that it lists for a Service
    (`externalIPs`, an EndpointSlice). It also refuses a Role that lets a program
    undo what holds it, and a binding that gives another bundle's program any
    right (ADR-0078 §15);
  - holds each container's addresses to the declared connections, and
    refuses a cluster DNS name no connection declares (§2 amendment of
    2026-12-08).

  The operator's objects carry no namespace, so each bundle directory is
  applied with `kubectl apply -n <bundle>`. Beside the directories it writes
  `apply.sh`, which applies each one so, and `kind.conf`, a kind cluster to
  apply them to (§4 amendment of 2026-12-08), and `leftovers.sh`, which lists the
  bundles left on the cluster that have none
  ([ADR-0071](0071-who-owns-a-running-workload.md), amended 2026-12-30). The demo
  is `tools/dolt-grpc-demo/k8s/`.
- Across placements, a microvm bundle may dial a kubernetes bundle
  ([ADR-0072](0072-placements-are-realizers.md) §4, `cloister-55424e`).
  `runtime plan` lowers the edge to a `connections/v1` entry and a connect
  grant. `cluster k8s` lowers it to a rule of the target's NetworkPolicy, which
  admits every source on that port, and `kind.conf` publishes the target
  Service's node port on host loopback.
  Every edge into that port is `none` (§3 amendments of 2026-12-08 and
  2026-12-31), and the kind job runs one such edge, with a dial from the host in
  the broker's place.
  `cluster up` refuses the edge by name until the host runtime starts a run
  with LLO's broker (`cloister-f40a86`). Any other edge across placements
  is refused by name, except kubernetes with knative, which share a cluster
  network (§2 amendment). A `workerd` row is refused by the parser
  ([ADR-0089](0089-workerd-is-a-runtime-inside-a-placed-bundle.md) §1). A
  `cloudRun` row is `cluster lower`'s alone, and its bundle's connections reach
  bundles placed there too (§2 amendment of 2027-01-01). A `knative` placement is
  checked by `cluster k8s` and never lowered (§2 amendment).
- Env lowering is `cluster lower`'s: it writes a connection's address into
  the manifest it writes for a bundle placed kubernetes or knative (§2
  amendment of 2026-11-18), the target's Service or a Service cloister does
  not place, and into the Terraform it writes for one placed on Cloud Run. An
  operator's own manifest carries the address by hand (the
  demo's `orders.yaml` passes `-db dolt.dolt.svc.cluster.local:3306`), and a
  launch plan carries no workload env. That is also why colliding guest ports
  are refused rather than shifted.
- The constructed `microvm` placement runs end to end from `cluster.toml`
  (`cloister-991e65`).
  - `runtime import --bundle` imports the bundle's pinned image and records
    the rootfs in cluster.lock.toml as one `[[inputs.<b>.oci.rootfs]]` row per
    platform (`platform`, `digest`, `image`, plus `symlinks` when it isn't the
    default; `cloister-1c4ef5`). The platform is the one LLO reports.
  - `runtime plan` emits the row for the host runtime's guest platform. It
    refuses, naming the import command, when that row is missing from the lock
    or its rootfs from the store.
  - `cluster up --env <env>` starts every microvm-placed bundle, targets
    before sources. A bundle counts as "bound" once its bind sockets exist; its
    health isn't checked ([ADR-0071](0071-who-owns-a-running-workload.md) §3). It supervises the
    runs in the foreground and stops them in reverse order. The host runtime
    cancels its LLO run on SIGINT/SIGTERM.
  - Live: the dolt/orders demo answered grpcurl over a declared edge. With the
    edge removed, orders exited 2 and `up` tore dolt down
    (`tools/dolt-grpc-demo/microvm/`).
  - Images come from an on-disk OCI layout, or since LLO v0.29.0 from their
    registry. `runtime import --bundle` with no `--layout` pulls the lock's
    pinned `identifier@sha256:…`, anonymously over HTTPS (`cloister-727354`).
    The CAS root and the run root sit on LLO's case-sensitive volume, which
    `runtime install` provisions. The published `dolthub/dolt-sql-server`
    image runs this way, with no env
    (`tools/dolt-grpc-demo/microvm-published/`).
- `expose = "edge"` is lowered for `microvm` by `cluster up`
  (`cloister-991e65`): each edge port is published on the host at
  `127.0.0.1:<port>` and relayed to the bundle's bind socket, for as long as
  `up` runs (ADR-0069 §2 defines the three values). A busy host port is
  refused by name before anything starts. The relay is interim; replaced by
  LLO's publish channel (`ley-line-open-797917`, `cloister-79bdeb`). On a
  `kubernetes` bundle the manifest opens the port, and `cluster k8s` holds it
  to opening no other (§3 amendment of 2026-12-30). On a `knative` one it is the
  route Knative gives the Service (§2 amendment of 2026-11-18), and no other way
  in is taken (§2 amendment of 2026-12-31).
- Not built: the "no `cluster.toml` field duplicates a forwarded spec field"
  rail beyond the Service-port check.
- Not built: ADR-0069 §2's rail "every connection resolves for every declared
  env". There is no env registry yet, so nothing knows which envs a cluster
  declares. A connection with no target for an env is refused only when that
  env is lowered (`runtime plan --env`, `cluster k8s --env`).

## Out of scope

- Running terraform, Helm or any deploy tool (forwarded means forwarded).
- Multi-cluster Kubernetes (one cluster locally, one namespace per bundle).
- The broker's protocol handling, which is LLO's (ADR-0035).
- Front-door framing of the README, which is decided elsewhere.
