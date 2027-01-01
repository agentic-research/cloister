# Cluster-in-a-pod deployment

Operator-facing guide for the [`cluster.toml`](../../cluster.toml)
deployment shape that lands [ADR-0009](../adr/0009-compute-substrate-portability.md)
Phase 1 (via [cloister-be0607](../../.beads/)). The result: **one
declarative file → three deployment targets (mac dev, Linux container,
k8s pod) — same source of truth.**

## What this gets you

A single `cluster.toml` describes a deployable cloister cluster
([ADR-0025](../adr/0025-bidi-toml-pipeline.md)); its schema is
[`manifest/cluster.capnp`](../../manifest/cluster.capnp).
The default cluster's bundles, their tiers and their connections are in
[`docs/reference/bundle-topology.md`](../reference/bundle-topology.md),
which is generated from `cluster.toml`; this doc focuses on the deployment
commands that launch them.

`task cluster:toml` generates `cluster.compose.yaml` from
`cluster.toml` (the Compose specification, no docker-specific directives).
`task cluster:up` starts it with podman, or with docker where there is no
podman, each through Docker Compose.

## Three deployment targets

### Mac dev — native processes, no containers

```sh
task cluster:dev   # spawns each bundle as a native process
                   # UDS sockets land in /tmp/cloister-dev/run/
                   # DO storage in $HOME/.cache/cloister-dev/do/
```

No container layer — same `cluster.toml`, read by
[`dev/cluster-dev.mjs`](../../dev/cluster-dev.mjs) and
spawned as subprocesses. The task runs `task cluster:toml` first, which writes
the declaration the gateway serves. An env row bound to a connection is set to the
connection's target for env `compose`: a port served on a unix socket is
that socket, moved under the run dir, and a port on a number is
`http://127.0.0.1:<port>`. An argument or a value that names where a connection is
dialled ([Connections](#connections)) is given the same address.
DO state persists in `$HOME/.cache/cloister-dev/` across runs.

**How a run ends.** Each bundle's process leads a process group of its own,
so Ctrl-C reaches the launcher alone, and the launcher stops each group:
SIGTERM, then SIGKILL five seconds later to one that has not ended. The end
of a hypervisor-tier bundle's process stops the run too. A cluster-tier
bundle's end does not: the run goes on without it. When every process has
ended the run dir is removed, and the run ends as `cloister cluster up` does:
with the highest status a process that ended by itself gave it (128 plus the
signal's number when a signal ended it, 1 when it could not be started); with
at least 1 when a process had to be killed or left what it started running;
and otherwise by the signal that stopped it, so a run stopped with every
bundle up ends as Ctrl-C ended it.

**What runs a bundle.** The gateway's Worker and notme's each run under
`wrangler dev`, by the wrangler installed for that Worker's directory (this
checkout, and `../notme/worker`), whatever wrangler is on `PATH`. Each listens on
`127.0.0.1` alone, whatever address its config names. Every other bundle is its
native binary, found on `PATH`.

**A missing program is surfaced, not fatal.** If `mache` isn't on `PATH`, or
`../notme/worker` holds no wrangler config or has no wrangler installed, that
bundle is skipped, and the plan says what to install or set; the rest of the
cluster still boots. This lets you dev cloister-router without first building
all sibling repos.

Useful env vars:

| Var | Effect |
|---|---|
| `CLUSTER_DEV_DRY_RUN=1` | Print the launch plan, don't spawn |
| `CLUSTER_DEV_BIN_<NAME>=/path` | Run this program for bundle NAME (upper-cased, hyphens → underscores), in place of the one found for it |
| `CLUSTER_DEV_DIR_NOTME_IDENTITY=/path` | Override the notme worker dir (default `../notme/worker`); its wrangler is named the config the dir holds, and a dir with none is skipped |
| `CLUSTER_DEV_INTERLACE_ROOT_PUBKEY=<base64>` | Pass `--var INTERLACE_ROOT_PUBKEY:<base64>` to the router's Wrangler dev process |
| `CLUSTER_DEV_INTERLACE_MASTER_PUBKEY=<base64>` | Pass `--var <name>:<base64>` to the router's Wrangler dev process, under the name `[gateway.actor].pubkeyBinding` gives the actor's public key. It is the key the actor's fingerprint names, `[gateway.actor].fingerprint` or `INTERLACE_ACTOR_FP` in `.env.local` |
| `CLUSTER_DEV_RUN_DIR=/path` | UDS dir (default `/tmp/cloister-dev/run`) |
| `CLUSTER_DEV_DO_DIR=/path` | DO storage dir (default `$HOME/.cache/cloister-dev/do`) |

If `cloister-router` or `notme-identity` (the hypervisor-tier bundles)
exits, the launcher tears the whole cluster down — those are the
load-bearing pieces and a partial cluster is more confusing than a
dead one.

### Linux self-host — podman or docker

```sh
task cluster:toml  # → cluster.compose.yaml
task cluster:up    # runs `podman compose up`, or `docker compose up`
```

`task cluster:up` drives podman where `PATH` holds it, and else docker. To choose
docker on a machine that has both, give it the command: `COMPOSE_CMD="docker
compose" task cluster:up`.

Either runs the cluster through Docker Compose, which is what CI starts one with.
Another compose is refused before anything starts, by what it says it is, and a
cluster it started is replaced by the next `task cluster:up`, which keeps its
state ([ADR-0009](../adr/0009-compute-substrate-portability.md)).

`podman compose` runs a compose program it finds on the machine, and
`PODMAN_COMPOSE_PROVIDER` names another. Docker Compose calls podman through
podman's socket, so start that first: `systemctl --user start podman.socket`.

### Kubernetes and Knative

A bundle placed `kubernetes` or `knative` for an env runs on a Kubernetes
cluster ([ADR-0070](../adr/0070-placements-and-channel-strength.md)):

```sh
cloister cluster lower --env prod             # the manifest each placement row names
cloister cluster k8s --env prod --out k8s     # checked, with what holds each bundle's pods
```

(One placed `cloudRun` has [a guide of its own](cloud-run.md).)

`cluster lower` writes each manifest from the bundle as `cluster.toml`
declares it: a Deployment and a Service on Kubernetes (a Job instead, for
a bundle declared `runs = "job"`), with a claim for
[the state it declares](#a-bundles-state-on-kubernetes), or a Knative Service.
It never overwrites a manifest that exists. `cluster k8s` holds each manifest to
the declared ports and connections, copies it, and adds its namespace, its
NetworkPolicies and, for a bundle placed `kubernetes`, a ResourceQuota. Beside
[the gateway's](#the-gateway-on-kubernetes) it writes what that serves. It reads a manifest as `kubectl` does, a list of any kind and a
`<<` merge included, and refuses what it cannot read alike, by
its line. Beside them it writes `apply.sh`, which
applies each directory, `leftovers.sh`, which lists the bundles on the cluster
that have none, and `kind.conf`, for a local kind cluster. Neither command
applies anything. The
[CLI reference](../reference/cli.md#cloister-cluster-k8s) says what
`cluster k8s` checks and refuses.

A manifest states what its bundle is started with, as `cluster.toml` declares
it: the image, the command and arguments, each variable and each limit. After
you change one of them, `cluster k8s` refuses the manifest until it says the
same, and names each difference. Write it there, or, where you have not edited
the manifest, delete it and run `cluster lower` again. So too once
`cluster resolve` has moved an image's digest.

What you add to a manifest is yours: another variable, a limit where the bundle
declares none, a sidecar. Where it runs several workloads or several containers,
say in its placement row which is the bundle:

```toml
[[bundles.placements]]
env = "prod"
kind = "kubernetes"
manifest = "orders.yaml"
name = "orders-api"     # the workload, where the manifest runs several
container = "app"       # its container, where that runs several
```

What differs by environment has a name in `cluster.toml`. A secret has a
`[[bundles.placements.secrets]]` row, and an address the name of its connection,
`${CLOISTER_CONNECTION_ADDR_<connection>}`. Where your manifest holds one that
`cluster.toml` has otherwise, the refusal prints what to write there. A text
that is to differ for another reason, such as a log level, is not the bundle's:
take its row out of `cluster.toml`, and state it in each manifest
([ADR-0074](../adr/0074-the-graph-is-derived-cluster-toml-holds-intent.md) §4).

A bundle placed `kubernetes` is every pod its manifest runs, a Job or a second
Deployment too. One placed `knative` is its Knative Service's pods, so `cluster
k8s` refuses another workload in its manifest: make that a bundle of its own,
placed `kubernetes`. A bundle's pods may call the pods its connections reach,
and port 53 of any address, where names are looked up. Those of a `kubernetes`
bundle may call each other too, on any port. A bundle that calls anything else
says so, `outside = "any"` under its `[bundles.external]`: a host outside the
cluster, a node, the cluster's own API server, a cloud's metadata server, or a
Service whose endpoints are no pods of its namespace, such as one of type
`ExternalName`. A policy holds only where the cluster's network enforces it:
kind's does from 0.32
([ADR-0070](../adr/0070-placements-and-channel-strength.md) §4).

A manifest may hold several Services: a second one for metrics, one with no
address of its own beside one that has one, or one for each of two workloads. A
Service presents a port of the bundle's when it has a TCP port of the same name,
number and `appProtocol`, and each port that peers may reach is presented by one
at least. The callers your connections name are admitted there. A Service that
presents none is for the bundle's own pods. Each selects pods, and those that
present the bundle's ports select by the same labels, or by labels that differ
in one value ([ADR-0070](../adr/0070-placements-and-channel-strength.md) §2).

A container keeps none of root's rights, whatever user its image starts it as. A
bundle whose program needs them says so, `needsRoot = true` under its
`[bundles.external]`: an official database image's does, which gives its data to
a user of its own and goes on as that user. It keeps root's rights over its
container's files and users. A program at a port below 1024 keeps the right to
listen there. `cluster lower` writes each container so, and `cluster k8s` holds
a manifest you wrote yourself to the same. One that keeps nothing says these
three things, and a container that does not is refused with the lines it needs:

```yaml
securityContext:
  allowPrivilegeEscalation: false
  capabilities:
    drop: [ALL]
  seccompProfile:
    type: RuntimeDefault
```

A pod is a guest of its node, so `cluster k8s` refuses one that asks for its
node's network, processes or files, or for a privileged container. What runs
the node itself, such as a network plugin or a storage driver, is no bundle:
apply it apart, and declare a connection to its Service where a bundle calls it.
The namespace `cluster k8s` writes for a bundle placed `kubernetes` is held to
Kubernetes' `baseline` level, so the cluster refuses such a pod whoever makes it
([ADR-0078](../adr/0078-needs-are-declared-once-every-placement-provides-them.md)
§11, §12).

A cluster has two priorities for its own pods, `system-cluster-critical` and
`system-node-critical`, and `cluster k8s` refuses a pod that names either
(`priorityClassName`). The ResourceQuota it writes has the cluster refuse any
other such pod in the namespace of a bundle placed `kubernetes`. It counts
nothing else, and a quota of your own holds beside it. Where a bundle's pods are
to go before others', name a PriorityClass that is applied apart from these
manifests.

A pod's volume is what its namespace holds, a claim, an image or a directory of
the pod's own. `cluster k8s` refuses one that the pod's node gets from
elsewhere, such as an `nfs` share. To give a bundle a share, a disk or a
directory of a node's, apply a PersistentVolume for it apart from these
manifests, and claim it in the bundle's own (`persistentVolumeClaim`). Name that
claim in the volume (`claimRef`), or the first that fits takes it. Knative takes
a claim where whoever runs the cluster enables it
(`kubernetes.podspec-persistent-volume-claim`, in its ConfigMap
`config-features`).

A volume may also be what a driver of the cluster's makes of what your manifest
says to it (`csi`, by its `volumeAttributes`). `cluster k8s` does not read that,
so it prints the volume as `unknown`, and a strict run (`--fail-on unknown`)
refuses it.

A pod holds a token for its cluster's API server only where its bundle calls
that server. Kubernetes gives one to each pod whose manifest does not say
otherwise, so `cluster lower` writes `automountServiceAccountToken: false` in
the pod's `spec`, and `cluster k8s` refuses a manifest of yours that does not,
or that asks for such a token by a volume or a Secret. A bundle whose program
calls that server, as a dashboard of the cluster does, declares a connection to
it:

```toml
[bundles.external]
outside = "any"          # that server's address is no pod's

[[connections]]
from = "dashboard"
name = "cluster-api"
appProtocol = "art.http"

[[connections.targets]]
env = "prod"
kubernetesService = { name = "kubernetes", namespace = "default", port = 443 }
```

Then leave that line out of a manifest of yours. `true` says the same, but
Knative refuses it
([ADR-0078](../adr/0078-needs-are-declared-once-every-placement-provides-them.md)
§14).

What the program may do at that server is what its service account may. Say it
by a Role and a RoleBinding, in a file of your own that the placement row lists
in `extraManifests`:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: dashboard
  namespace: dashboard
rules:
  - apiGroups: [""]
    resources: [configmaps, pods]
    verbs: [get, list, watch]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: dashboard
  namespace: dashboard
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: dashboard
subjects:
  - kind: ServiceAccount
    name: default
    namespace: dashboard
```

That gives it rights in the bundle's own namespace. `cluster k8s` reads them,
and refuses one by which the program could undo what holds it there, or reach
past its bundle. A change of its Namespace, a write of a NetworkPolicy or a
Service, and the verbs `escalate` and `bind` are such rights, and ADR-0078 §15
lists the others. A `*` gives them too, so name what the program needs. The
binding names the bundle's own accounts, or people.

A program that is to run pods, such as Jobs, has its bundle placed `kubernetes`.
Nothing in a `knative` one's namespace holds a pod that is not its Service's, so
`cluster k8s` refuses each right to run one there.

What is the whole cluster's is no bundle's, and `cluster k8s` refuses it in a
manifest: a ClusterRole or its binding, a CustomResourceDefinition, a webhook's
configuration, a PersistentVolume, a PriorityClass. Whoever runs the cluster
applies it before these manifests, and apart from them. A dashboard that reads
every namespace gets its rights that way. A controller with kinds of its own is
applied so as a whole
([ADR-0078](../adr/0078-needs-are-declared-once-every-placement-provides-them.md)
§15).

If your cluster adds a container to each pod that changes the pod's network, as
a mesh's may, that level refuses the pod. Declare the bundle's Namespace in its
manifest then, or in a file the placement row lists in `extraManifests`, with
the label `pod-security.kubernetes.io/enforce: privileged`. `cluster k8s` copies
it in place of its own. A Namespace of yours with no such label is printed as
`unknown`, and a strict run (`--fail-on unknown`) refuses it.

If your cluster adds a sidecar to each pod, the policy holds that too, so
declare what the sidecar calls. A mesh's control plane is a Service cloister
does not place, and a connection reaches one by its name, namespace and port:

```toml
[[connections]]
from = "orders"
name = "mesh"
appProtocol = "art.tcp"

[[connections.targets]]
env = "prod"
kubernetesService = { name = "mesh-control", namespace = "mesh", port = 15012 }
```

No value in your manifest names what a sidecar calls, so `cluster k8s` prints
that connection as `unknown`, and a strict run (`--fail-on unknown`) refuses it.
A NetworkPolicy of yours that names the connection's namespace says that it is
used. Put one in the manifest, or in a file the placement row lists in
`extraManifests`:

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: mesh
spec:
  podSelector: {}
  policyTypes: [Egress]
  egress:
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: mesh
```

`cluster k8s` refuses such a policy where it lets the bundle's pods call what
`cluster.toml` does not declare. Where a bundle declares `outside = "any"`, one
can narrow what it calls. It then says all of it, so name what the bundle's
connections reach there too, and port 53.

Who calls a `kubernetes` bundle is declared too. Its own pods and the callers
your connections name reach it, and `cluster k8s` refuses a NetworkPolicy in its
manifest that admits anyone else. A caller that is no bundle, such as an ingress
controller or a metrics scraper, needs a port with `expose = "edge"`. Set it on
the bundle's port, or for one environment on that placement's row.
`cluster lower` then writes a policy `<bundle>-edge` in the manifest, which
admits every source to that port. Narrow it to the callers you have, here the
pods of a namespace `ingress`:

```yaml
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: ingress
      ports:
        - protocol: TCP
          port: 8080
```

`cluster k8s` prints each caller the manifest admits there. A connection into
the port has strength `none`, since who else calls is your manifest's to say. A
policy you apply apart from the manifest is not read
([ADR-0070](../adr/0070-placements-and-channel-strength.md) §3).

What brings requests in to a `kubernetes` bundle from outside the cluster is an
object of yours in the manifest: an Ingress, an HTTPRoute, or a Service of type
`NodePort` or `LoadBalancer`. A Service publishes every port it has, so that
type is refused unless each of them has `expose = "edge"`. Where the bundle has
other ports too, leave the Service that `cluster lower` wrote as it is, and
publish the open port by a second one, here in a file that the placement row
lists in `extraManifests`:

```yaml
apiVersion: v1
kind: Service
metadata:
  name: web-outside
spec:
  type: LoadBalancer
  selector:
    app.kubernetes.io/name: web
  ports:
    - port: 80
      targetPort: 8080
```

The cluster gives that Service its address, and lists by itself the pods that
answer for it. `cluster k8s` refuses a manifest that says either: `externalIPs`,
by which the Service would answer at an address of somebody else's, or an
EndpointSlice, by which it would send its callers to one.

A caller through a node port may arrive with a node's address. To narrow the
policy by the caller's own, set `externalTrafficPolicy: Local` on the Service.

Callers outside the cluster reach a `knative` bundle by the route Knative gives
its Service, where the bundle's port has `expose = "edge"`. `cluster lower` then
leaves out the label that keeps the Service inside. Its name there ends in the
cluster's domain, which whoever runs the cluster sets (`config-domain`, in
namespace `knative-serving`). While that names none, no Knative Service answers
outside. To give the bundle a name of your own, map it to the Service, in a file
that the placement row lists in `extraManifests`:

```yaml
apiVersion: serving.knative.dev/v1beta1
kind: DomainMapping
metadata:
  name: shop.example.com
  namespace: shop
spec:
  ref:
    apiVersion: serving.knative.dev/v1
    kind: Service
    name: shop
```

Whoever runs the cluster gives the bundle's namespace that name by a
ClusterDomainClaim, applied before these manifests, or lets each namespace claim
one (`autocreate-cluster-domain-claims`, in `config-network`).

No policy says who calls a Knative bundle, so `cluster k8s` refuses whatever
else in its manifest would lead callers in from outside. That is an Ingress, an
HTTPRoute, a Service of type `NodePort` or `LoadBalancer`, and a Route or a
DomainMapping of a Knative Service whose port has not `expose = "edge"`
([ADR-0070](../adr/0070-placements-and-channel-strength.md) §2).

After a change to `cluster.toml`, run `cluster k8s` again and apply what it
writes. Each policy replaces the one before, so a connection you took out is
refused. A bundle you took out runs until you delete it, since applying the
other directories deletes nothing. List what is left:

```sh
sh k8s/leftovers.sh --context <context>
# bundle "cart" in namespace "cart"
```

It lists the bundles of this `cluster.toml` and env alone, and one that you now
apply in another namespace with the namespace it left
([ADR-0071](../adr/0071-who-owns-a-running-workload.md)). What to delete depends
on where the bundle was placed:

- **`kubernetes`:** its namespace, which is the bundle's own:
  `kubectl delete namespace cart`. A volume its manifest claims, as for its
  state, goes too where `kubectl get pv` gives it the reclaim policy `Delete`.
- **`knative`:** its Knative Service, its policy, and whatever else its manifest
  held, since other bundles may be in the namespace:
  `kubectl delete -n shop service.serving.knative.dev/cart networkpolicy/cloister-calls-cart`.

Don't delete a bundle's policies alone. Its pods would run on with nothing to
hold them, and `leftovers.sh` would no longer list it.

It lists bundles, and not their objects. When a bundle you still declare gives
one up, or moves between `kubernetes` and `knative` in the namespace it has,
delete what it ran as before. When it leaves `knative`, delete its Knative
Service before you apply the new directory: Knative keeps a core Service of the
same name, and takes yours back.

#### The gateway on Kubernetes

The bundle that runs the gateway is placed as any other is, by a row of its
`[[bundles.placements]]`:

```toml
[[bundles.placements]]
env = "prod"
kind = "kubernetes"
manifest = "cloister-router.yaml"
```

No registry holds its image, which `task image` builds from this repository.
Push it to one that your cluster pulls from, write its name there as the
bundle's `image`, and run `cloister cluster resolve`, which pins it. On kind,
`kind load docker-image cloister:0.1.0 --name <cluster>` gives it to the node,
and no registry is needed.

`cluster k8s` writes what the gateway serves from `cluster.toml` as it is now,
beside its manifest: one ConfigMap, `cloister-gateway`, which `cluster lower`
has the gateway's container mount at `/etc/cloister`. You don't run
`cluster generate` first. The gateway reads it once, as it starts, so the copy
of its manifest says in an annotation of its pods which it is. After an edit of
a route, two commands bring the new files and a pod that serves them:

```sh
cloister cluster k8s --env prod --out k8s
sh k8s/apply.sh --context <context>
```

One pod at a time has the gateway's state, so it is away for a second or two
while one ends and the next starts. Where nothing that it serves has changed,
its pod stays. `kubectl diff -f k8s/cloister-router -n cloister-router` shows an
edit before it is applied. To go back, undo the edit in `cluster.toml` and apply
that: `kubectl rollout undo` brings an earlier pod back, and not what it served.

A configuration value is an env row of the gateway's bundle, and a secret has
its name in a `[[bundles.placements.secrets]]` row, as another bundle's has. Its
port is `expose = "edge"`, and what leads callers there from outside the cluster
is yours to add to the manifest, such as an Ingress. The gateway answers to its
Service's name and to an address; any other name, such as that Ingress's host,
goes in the env row `ALLOWED_HOSTS`.

What a bundle needs that Kubernetes does not give is refused by name, such as a
workspace, or a port that is served on loopback alone. This repository's own
gateway dials bundles that need both, so its cluster is not placed there whole.
And an edge between two bundles there is held by a NetworkPolicy: a connection
that asks for more, as the gateway's to notme does here
(`minStrength = "capability"`), is refused until it asks for `"policy"`
([ADR-0070](../adr/0070-placements-and-channel-strength.md) §3).

## Where inputs run (ADR-0030 §A5, ADR-0089 §5)

Per ADR-0030, `cluster.toml [inputs.*]` blocks carry an optional
`tenancy` sub-table. Its `host` names the bundle the input runs in. The
compose emitter (`cli/lib/cluster/emit-compose.mjs`) labels each bundle's
service `cloister.colocated-inputs=<name>,<name>,...` with the inputs that
run in it, so operators can see at a glance which inputs share it.

### How an input's host is read

One function, `inputHosts` in `cli/lib/cluster/hosts.mjs`, reads it for
the parser, the compose emitter and `lint:bundle-isolation`:

1. **`tenancy.host`**: the bundle it names. The parser refuses a name
   that is no declared bundle.
2. **No `host`, and a bundle of the input's name**: that bundle (e.g.
   `[inputs.mache]` runs in `[[bundles]] name="mache"`).
3. **Neither**: the input runs outside the cluster, reached by a
   connection or a URL, and labels no bundle.

Nothing is read from a bundle's tier or from the order bundles are
declared in. Until 2026-12-08 the third case was placed in the first
hypervisor-tier bundle declared, and a cluster with none was refused
([ADR-0089](../adr/0089-workerd-is-a-runtime-inside-a-placed-bundle.md)
§5, amended). `workerdId` and `sharesWorkerdWith` are retired: the
parser refuses a value in either and names the key to write (`host`,
`sharesHostWith`).

### Shapes

An input's shape is declared by fields that are read: its `tenancy.host`,
and `perTenant` on the bundle it runs in. `tenancy.mode` once named these
three shapes; nothing read it, and the parser refuses it now and names the
field to write
([ADR-0030](../adr/0030-multi-workerd-tenant-isolation.md) §A5, amended
2026-12-21).

| Shape | Declared by | When it fits |
|---|---|---|
| **co-located** | `tenancy.host` names the bundle whose process it runs in. OSS-launch default; matches today's single-workerd shape. | Trusted-tier identity (notme), in-process tool bundles, OSS "docker run cloister" deployments. |
| **its own process** | No `host`: it runs in the `[[bundles]]` entry of its own name, reached over a connection (UDS / loopback HTTP / CF tunnel), or, with no such bundle, outside the cluster. | Go-native or non-V8 servers like mache (per cloister-18f456 disposition); existing sidecar deployments. |
| **per-tenant** | `perTenant = true` on the bundle it runs in ([ADR-0034](../adr/0034-multi-tenant-access-spec.md)): the compose file runs that bundle once per `tenantDispatch` row that reaches it. Strongest isolation under ADR-0030 §D1. | Multi-tenant production where peers MUST be process-isolated (vault, future hosted-multi-org). |

### Example: an input that runs in the gateway's bundle

```toml
[inputs.notme]
ref     = "github://agentic-research/notme@<SHA>"
version = "0.2.0"

  [inputs.notme.tenancy]
  host           = "cloister-router"
  trustedTier    = true
  sharesHostWith = []
```

The emitted compose service gains
`labels: - "cloister.colocated-inputs=notme"` on `cloister-router`. The row
says where the input's code runs, and puts none there: the host's image has to
hold it. The gateway's holds cloister's Worker alone, so the root cluster runs
notme in a bundle of its own.

### Example: mache in its own process (Go-native)

```toml
[inputs.mache]
ref     = "github://agentic-research/mache@<SHA>"
version = "0.17.0"
# no tenancy: it runs in the bundle named "mache", a [[bundles]] entry
```

This matches the existing topology: a `[[bundles]] name="mache"`
entry declares the process and the port it serves; the input pins the
upstream's tools and the image the bundle runs. Mache is world-3
(Go-native cgo through tree-sitter, per cloister-18f456); a
workerd-bundle co-location is the WRONG direction regardless of
ADR-0030.

### What an input is held to

The parser holds each input's host to a declared bundle and its
`trustedTier` to that bundle's tier, and refuses `trustedTier = true` on
an input that runs in no bundle. `lint:bundle-isolation` Inv 7 holds a
tenant row to the bundle it reaches. An input is held to its host, not to
a Worker inside it: nothing joins an input to a Worker in a workerd
config.

## Verifying your deployment

`task smoke:compose-serves` starts this repository's cluster as an operator
does, in a directory of its own: `cloister artifacts pull` fetches each image
the lock pins, by its digest, and `cloister cluster up` starts the cluster. It
holds what runs to what `cluster.toml` declares:

- Every service the compose file writes runs, and goes on running.
- With no authority pinned, the gateway answers a caller with no lease as it
  should: its health, the MCP servers its registry lists, notme's health at
  `/identity/health`, and the refusal at `/mcp`
  ([`dev/gateway-answers.mjs`](../../dev/gateway-answers.mjs)).
- With one pinned, a caller its lease admits is listed exactly the tools the
  declaration names of each upstream a bundle runs, and a tool of each does its
  work on the workspace.
- The target of each edge `cloister cluster graph` calls held answers its caller,
  and no other bundle.
- `cloister cluster up`, run again, leaves each container as it is. Once
  `cluster.toml` has changed what the gateway dials, or a container has been
  killed, it makes that anew, with what joined its network namespace. The
  gateway goes on running, and each serves through it as it did
  ([ADR-0075 §24](../adr/0075-one-graph.md)).
- Once a route is taken out of `cluster.toml`, it makes the gateway anew and
  nothing else, and the gateway serves that route no more
  ([ADR-0090 §4](../adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)).

It needs Docker with the compose plugin, or podman with Docker Compose, and the
gateway's image, which no registry holds:

```sh
task image:tools                             # one-time: melange and apko, installed with Go
task image:load                              # build the gateway's image and load it into Docker
task smoke:compose-serves                    # this repository's cluster
task smoke:compose-serves -- agent-cluster   # a scaffold of a recipe
```

For podman, `task image:load ENGINE=podman` loads the image, which is built in
Docker all the same, and `task smoke:compose-serves -- podman` runs the check.

`task smoke:lowered-gateway` places the same gateway on a new kind cluster, with
an authority of its own in notme's place, and edits what it serves there: a
route that is taken out is served no more by the pod that the next apply starts,
which has the state of the one before it. It needs kind 0.32 or newer, kubectl,
Docker and the gateway's image.

CI runs both on every pull request, the first for this repository's cluster on
both engines and for a scaffold of each recipe that declares an input. The gate
(`task lint`) starts no container. It runs the code the image's build makes, beside a stand-in
for each server the gateway's host dials, and asks that gateway what it answers
with a lease and with none (`gen/test/emit-workerd-code.test.mjs`).

## Schema anatomy

The full schema is in [`manifest/cluster.capnp`](../../manifest/cluster.capnp).
[`cluster.toml`](../../cluster.toml) declares one `Cluster`:

```toml
[metadata]
name = "art-default"
version = "0.1.0"

[[bundles]]       # who runs: one table per bundle
# ...

[[connections]]   # who reaches whom: one row per edge (ADR-0075)
# ...
```

Compose runs the cluster as the project of its `[metadata].name`, so that is
lower-case letters, digits, hyphens and underscores, and starts with a letter or
a digit. A bundle's name is a DNS label
([ADR-0078 §7](../adr/0078-needs-are-declared-once-every-placement-provides-them.md)).

### Bundle kinds and tiers

Each bundle's kind and tier, what each kind is, and why each
hypervisor-tier bundle is one are in
[`docs/reference/bundle-topology.md`](../reference/bundle-topology.md),
generated from `cluster.toml` and the schema
([ADR-0087](../adr/0087-a-page-that-restates-a-declaration-is-rendered-from-it.md)).
A tier is [ADR-0011](../adr/0011-hypervisor-bundle-boundary.md)'s
three-criterion test, and is documentation and audit, not a runtime gate.

### Connections

Each `[[connections]]` row declares "bundle A reaches a port bundle B
declares". A names the connection in an env row under its
`[bundles.external]`, `{ name = "BINDING", connection = "<name>" }`, and
reads the address there. Every edge is a connection: `[[wires]]` is
retired, and the parser refuses it, printing the connection to write
(ADR-0075 §9, §12). For a connection between two compose bundles, `emit-compose`:

1. Sets env var `BINDING` in A's container to the address of B's port:
   the socket's path for a port served on a unix socket; for a port on a
   number, `http://<B>:<port>`.
2. Gives A its reach. A socket's directory is mounted into each bundle
   that binds a socket in it and each bundle with a connection to one,
   and into no other (ADR-0075 §5, §11). A port on a number is reached
   over a network that attaches A and B and nothing else,
   `inside.<A>.<B>` (ADR-0075 §6, §7). Where B's program serves the port on
   loopback alone, whatever address it is told, B's `[[bundles.ports]]` row
   says `loopbackOnly = true`, and compose runs a relay beside B, named
   `<B>.<port name>`, that presents the port on that network (ADR-0091).
   `docker compose ps` shows it.

A program that takes a host and a port apart, or an address in an argument or
inside a text, is given it there. A's `args` and its env rows' `value` name the
connection, and every placement writes its own address in:

| In `args` or a `value` | Becomes, under compose |
|---|---|
| `${CLOISTER_CONNECTION_URL_<name>}` | `http://<B>:<port>`, what a row with `connection` holds |
| `${CLOISTER_CONNECTION_ADDR_<name>}` | `<B>:<port>` |
| `${CLOISTER_CONNECTION_HOST_<name>}` | `<B>` |
| `${CLOISTER_CONNECTION_PORT_<name>}` | `<port>` |

So `value = "app@tcp(${CLOISTER_CONNECTION_ADDR_orders-db})/shop"` is right under
compose, on Kubernetes and in a microVM alike
([ADR-0078 §5](../adr/0078-needs-are-declared-once-every-placement-provides-them.md)).

The parser refuses a connection whose ends or port are not declared, and an env
row with `connection` to one whose protocol has no URL form, `art.mysql` for
instance: it says which of these to write in its place. `emit-compose` refuses a
per-tenant target it cannot address (see
[the tenancy model](../reference/tenancy-model.md)).

A connection is directional. Two bundles that each call the other
declare two.

The network of a connection is internal: no container leaves the cluster
by it, and none reaches Docker's own host there. One does reach the host of
podman run as root, at what that host serves on every address
([ADR-0078 §13](../adr/0078-needs-are-declared-once-every-placement-provides-them.md)).
A bundle that calls hosts outside says so, `outside = "any"` under
its `[bundles.external]`, and is given a network of its own with a way out,
`outside.<A>`
([ADR-0078 §10](../adr/0078-needs-are-declared-once-every-placement-provides-them.md)).
One whose port is published on the host is on such a network too,
`published.<A>`, since Docker publishes no port from an internal one.

A container keeps none of root's rights, unless its bundle says that its program
needs root, `needsRoot = true` in the same table
([ADR-0078 §11](../adr/0078-needs-are-declared-once-every-placement-provides-them.md)).
`cloister cluster up` names each service whose image starts as root and whose
bundle does not say so.

A connection names no transport: what carries it is derived from where
its two ends run. Inside the pod it is plain, with no AEAD, per the
[ADR-0005](../adr/0005-internal-wire-leyline-net.md) amendment of
2026-04-30.

**How cloister-router reaches a peer.** Its connection's binding
(`ROSARY_BUNDLE`, for `rosary-bundle`) is generated into the config the
gateway's host serves (`gateway/config.capnp`, which `cloister cluster generate`
renders, ADR-0090 §2), bound to an external service named for the Worker and the
binding, `cloister.ROSARY_BUNDLE`. Every placement gives that service its
address on workerd's command line. Compose writes
`--external-addr=cloister.ROSARY_BUNDLE=rosary:8383`, and for a port served on a
unix socket the socket's path, `unix:/run/…`. A Worker's JavaScript cannot dial
`AF_UNIX`, and does not need to: workerd dials the address itself
([ADR-0075 §14, §15](../adr/0075-one-graph.md)).

A socket a request names is reached through a **companion** (ADR-0005):
the bundle a `udsForward` backend names. `UdsForwardToolBackend` POSTs the
capnp ToolCall to it with two transport-indicator headers:

```
X-Cloister-Transport: uds
X-Cloister-Socket-Path: /run/cloister-uds/<bundle>.sock
```

Companion connects to the named socket, proxies the bytes, returns
the ToolResult. The companion therefore MUST mount the socket directory
of every bundle whose socket it dials. Under compose that follows from a
connection: `emit-compose` mounts a socket directory into the bundles that
bind a socket there and the bundles with a connection to one, and into no
other, so the companion's dial is declared as a connection from the
companion to that bundle (ADR-0075 §5, §11). This repository's cluster has no
such backend, so it declares no companion;
[notme-proxy's page](../tenants/notme-proxy-mcp.md#declaration) holds the
declaration of one.

## Bootstrap path (cold-start)

The containers start in no order. A call to one that is not there yet fails at
once, and the next finds it once it is
([ADR-0075 §24](../adr/0075-one-graph.md)).

1. **cloister-router** opens its Durable Object volume (see
   [Persistence](#persistence)), which is empty if this is the first boot.
2. **notme-identity** makes its master key on the first request that needs
   it. The workerd config its image runs keeps the key in memory alone
   (`NOTME_KEY_STORAGE = "ephemeral"`), so it makes a new one each time its
   Durable Object starts.
3. **cloister-router** fetches the CA bundle from notme-identity through
   `env.NOTME`, the binding of its connection `notme`, and caches it for
   4 min.
4. **mache**, **rosary** and **llo**, ley-line-open's daemon, open the ports
   their connections reach (see the
   [topology](../reference/bundle-topology.md)) and serve MCP to
   cloister-router. The daemon parses the workspace before it opens its own
   ([what that takes](../tenants/llo-mcp.md#run-it)).
5. cloister-router opens HTTP on its port `mcp` (8787 as declared) for
   external clients.

notme makes its own master key, and nothing imports one. The gateway is
given the public half, `INTERLACE_ROOT_PUBKEY`, and takes the CA bundle of
that key alone ([ADR-0007](../adr/0007-interlace-substrate.md), amended
2026-12-24), so when notme makes a new key, every lease is refused until the
gateway is given the new one
([CA bundle unavailable](#ca-bundle-unavailable-503-from-mcp)). A cluster
whose notme keeps one key waits on notme: its config writes how the key is
stored, and reads no variable for it (`cloister-ca2582`).

## Persistence

The gateway declares the state it keeps across runs, `state = "cloister-do"`
in `cloister-router`'s `[bundles.external]` table, and compose mounts a
volume of that name at `/data` in its container
([ADR-0078 §4](../adr/0078-needs-are-declared-once-every-placement-provides-them.md)).
Compose names the volume for its project: `art-default_cloister-do` for this
repository's cluster. It holds:

- BeadStore SQLite (per-repo bead state)
- TrustStore SQLite (singleton, lease counters + attestations + pending)
- BlobStore SQLite (singleton, content-addressed blobs)

A bundle that declares no state is given none. A `perTenant` bundle that
declares one keeps one per tenant, `<state>-<tenant>`, so offboarding a
tenant removes one volume.

What a bundle writes anywhere else ends with its run. Compose would start a
container that has ended again with all of it, so `cluster up` removes each
that has, and compose makes a new one
([ADR-0078 §8](../adr/0078-needs-are-declared-once-every-placement-provides-them.md)).
Its log goes with it: `up` says how each ended, and prints the last lines of
the log of one that failed.

A bundle you take out of `cluster.toml` stops with the next `cluster up`, or
with `cluster down`: each removes its container and the networks it was on. Its
state stays, and the command says where, for you to keep or remove
([ADR-0071](../adr/0071-who-owns-a-running-workload.md)). A cluster is known by
its name, so take it down before you change that.

### A bundle's state on Kubernetes

A bundle placed `kubernetes` keeps the state it declares in a claim
(`PersistentVolumeClaim`) of that name, in its own namespace:

```toml
[bundles.external]
image = "docker.io/library/postgres:17"
needsRoot = true
state = "orders"

[[bundles.external.env]]
name = "PGDATA"
value = "/data/pgdata"
```

`cluster lower` writes the claim, and a Deployment or Job whose container has it
at `/data`
([ADR-0078](../adr/0078-needs-are-declared-once-every-placement-provides-them.md)
§4). Of the claim, know this:

- **How much it asks for is yours to write.** It says 1 GiB, and how much a
  bundle keeps differs by environment. You may ask for more later where the
  storage class lets a claim grow (`allowVolumeExpansion`), and never for less.
- **It begins empty.** Docker and podman fill a new volume with what the image
  has at that path. A new volume's root directory is root's, and the pod's group
  may write there. So a program that is strict about who owns its directory
  wants one of its own beneath `/data`, as `PGDATA` is above.
- **One pod at a time has it** (`ReadWriteOncePod`), so that no two processes
  write one store. Each pod ends before the next one starts, and the bundle
  doesn't answer in between.
- **It goes with its namespace.** What it kept is deleted too, where
  `kubectl get pv` gives the volume the reclaim policy `Delete`.

Where you declare a state for a bundle whose manifest exists, `cluster k8s`
refuses the manifest and prints what to write in it. If you have not edited the
manifest, delete it and run `cluster lower` again. The bundle is then changed in
place.

A bundle that you rename has another namespace, and its claim there begins
empty. A claim also keeps the access mode it was made with. In both cases, give
its volume to the new claim. First have the cluster keep the volume. Then
delete the old claim, with the pods that have it, and name the new one in the
volume:

```sh
VOLUME=$(kubectl get persistentvolumeclaim orders -n db -o jsonpath='{.spec.volumeName}')
kubectl patch persistentvolume "$VOLUME" -p '{"spec": {"persistentVolumeReclaimPolicy": "Retain"}}'
kubectl delete namespace db
kubectl patch persistentvolume "$VOLUME" -p '{"spec": {"accessModes": ["ReadWriteOncePod"], "claimRef": {"namespace": "store", "name": "orders", "uid": null, "resourceVersion": null}}}'
sh k8s/apply.sh --context <context>
```

Here bundle `db` is now called `store`. A disk that is there already is given to
a bundle in the same way: apply a PersistentVolume for it, apart from these
manifests, with that access mode and a `claimRef` that names the claim.

Knative and Cloud Run keep no state for a bundle yet, so `cluster.toml` is
refused where it places one that declares a state there.

### Why `/data`

`/data` is where every placement gives a bundle its declared state: compose
mounts the volume there, a pod its claim, and ley-line-open a microVM guest's
state. Three files say the gateway keeps its store at `/data`, and each is
held to it:

- [`cluster.toml`](../../cluster.toml): the gateway declares `state`. Lint
  Inv 20 refuses a workerd config that writes to disk for a bundle that
  declares none.
- [`config.capnp`](../../config.capnp): workerd's `do-storage` disk is
  `/data`. Inv 20 refuses a writable disk anywhere else, and
  `lint/test/image-state.test.mjs` holds the Durable Object store to
  `/data` itself.
- [`apko.yaml`](../../apko.yaml): the image's `/data` is a directory its user
  owns, so a fresh volume is writable. `/data/do` is an empty file.

Until ADR-0078 §4 the same volume was mounted at `/data/do`. It keeps its
store: run `cloister cluster generate` and the regenerated compose file
mounts it at `/data`, where the image now reads it. A compose file written
before then mounts it at `/data/do`, and a runtime refuses to mount a
directory onto the file the image puts there, so that run fails to start
rather than start the gateway on an empty store and a new signing key
(ADR-0018).

With `CLOISTER_DO_BIND` set to a host directory, each state is that
directory's subdirectory of the state's name. The gateway's store used to be
`<dir>/cloister-router`; when that exists and `<dir>/cloister-do` does not,
compose refuses to start the gateway and names the `mv` that keeps it.

The timing constants security rests on are held by `task lint:timing`
(`lint/timing-invariants.mjs`, `cloister-7ea4c4`): the nonce ledger keeps a
nonce at least twice the lease's skew bound, and the gateway's maximum CA
bundle age is notme's.

### When a cluster stops

`task cluster:down` has compose send each container `SIGTERM`, all of them at
once, but for a relay, which is stopped after the bundle that runs in its network
namespace. Compose kills a container that has not ended 10 seconds later.

On `SIGTERM` workerd takes no new connection, answers the requests it has, and
ends. A request that takes longer than those 10 seconds is cut off. A write
workerd has answered for is in the store by then, and the store is on the volume.

### Persistence smoke test (manual)

Every `POST /mcp` carries a lease
([mcp-client.md](../integration/mcp-client.md#auth-every-call-carries-a-lease)),
so these calls go through the harness shim at `127.0.0.1:8799`, which signs
each request it forwards with a certificate under the gateway's trust root,
printed by the program `HARNESS_SHIM_CERTIFICATE_COMMAND` names
([src/harness-shim](../../src/harness-shim/README.md#run-it)), and relays a 2xx
answer once its receipt verifies against the gateway's receipt key, which it
is given as `HARNESS_SHIM_RECEIPT_KEY`, and the actor the gateway names, given
as `HARNESS_SHIM_RECEIPT_ACTOR_FP`
([what it checks](../../src/harness-shim/README.md#what-it-checks)).

```sh
task cluster:up &              # backgrounds the cluster
sleep 5
# Create a bead via the cluster
curl -X POST http://127.0.0.1:8799/mcp \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call",
       "params":{"name":"bead_create",
                 "arguments":{"repo":"/test","title":"persistence-test"}}}'

task cluster:down              # SIGTERM → drain → exit; volume preserved
task cluster:up &              # fresh container start
sleep 5
# Verify the bead is still there
curl -X POST http://127.0.0.1:8799/mcp \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call",
       "params":{"name":"bead_search",
                 "arguments":{"repo":"/test","query":"persistence-test"}}}'
# Should return the bead created earlier.
```

Run this with `task cluster:down` AND `task cluster:down DESTROY=1`
followed by `cluster:up` — the second case starts fresh (volume
removed); the bead does NOT come back. That's expected and confirms
the volume is the persistence boundary.

### Backup strategy

The gateway's store is the volume `art-default_cloister-do`. Its SQLite files are
workerd-managed; they're safe to copy when no writes are in flight. So:

1. `task cluster:down`, so that nothing writes
2. Copy the directory the engine keeps the volume in. Its files are the
   container's user's, so copy them as one who may read them:

   ```sh
   # podman
   podman unshare cp -a "$(podman volume inspect -f '{{.Mountpoint}}' art-default_cloister-do)" /backup/
   # docker
   sudo cp -a "$(docker volume inspect -f '{{.Mountpoint}}' art-default_cloister-do)" /backup/
   ```

3. `task cluster:up` to resume

Online (no-downtime) checkpoint isn't supported today — workerd doesn't
expose a `flush-now` signal. Filed as a follow-up bead when self-hosters
need it operationally.

## Troubleshooting

### "no compose-capable runtime found", or a compose that is refused

`task cluster:up` found neither podman nor docker, or found one whose compose is
not Docker Compose. Install both of what it needs, an engine and Docker Compose:

```sh
sudo apt install podman docker-compose-v2   # Ubuntu
sudo apt install podman docker-compose      # Debian
sudo dnf install podman docker-compose      # Fedora
```

On a Mac, install Docker Desktop, or Podman with Docker Compose. You do not need
docker where you have podman.

### Bundle can't reach another bundle's UDS

Check the volume mounts. Compose names each service's container within the
cluster's project, and lists them:

```sh
docker compose -f cluster.compose.yaml ps    # or: podman compose
docker inspect <container> | grep -A2 Mounts # or: podman inspect
```

Each should show the socket directories it binds in or has a connection
to, and no others. `cloister cluster graph` lists who holds which.

### CA bundle unavailable (503 from /mcp)

The lease gate answers `-32005` when it has no CA bundle to check a lease
against: cloister-router has no `INTERLACE_ROOT_PUBKEY`, or one that is not
the key notme signs with now, or notme does not answer. The gateway logs each
refusal with its cause (`"target":"lease_gate"`), and names both keys when
they differ. While `cluster.toml` gives it no such key, `cloister init`,
`cloister cluster generate` and `cloister cluster up` each say so.

Declare notme's current public key as `INTERLACE_ROOT_PUBKEY`, an env row of
cloister-router in `cluster.toml`, which the placement sets
([ADR-0090 §5](../adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)),
and keep notme running. The cluster's own notme gives the key through the
gateway:

```sh
curl -s http://localhost:8787/identity/internal/ca-bundle | jq -r '.keys[.keyId]'
```

It is a new key each time notme makes one
([Bootstrap path](#bootstrap-path-cold-start)), and the gateway needs that one
then. The gate is off only in dev mode with no authority
([ADR-0053](../adr/0053-lease-gate-authority-resolution.md)), which no
configuration this repository ships turns on (`lint:no-dev-mode`), so without
the key every call is refused. See
[ADR-0007](../adr/0007-interlace-substrate.md) + the
[threat model](../security/threat-model.md) for the full pipeline.

### "bad gateway" (502)

cloister-router relays `/identity/*` to notme, and a tenant's requests to
that tenant's gateway. It answers 502 when the one it relays to gives no
answer, and logs the binding the request went through (`"target":"relay"`).
Check that the bundle the binding reaches is running, and that both ends
share its socket's directory
([above](#bundle-cant-reach-another-bundles-uds)).

### "is declared more than once: a variable has one value"

An env row's name is declared once per bundle, the rows bound to
connections included (ADR-0075 §12). The parser refuses a second:

```
bundle "cloister-router" env "NOTME" is declared more than once: a variable has one value, so declare it once
```

Give each row a name of its own.

## The gateway's OCI registry (cloister-cabd57)

The gateway serves an OCI registry at `/v2/`, over the API of the
[OCI Distribution Spec v1.1](https://github.com/opencontainers/distribution-spec/blob/main/spec.md).
[`cluster.toml`](../../cluster.toml) declares it, a route of the kind
`ociRegistry`, and [`src/routes/oci-registry.ts`](../../src/routes/oci-registry.ts)
answers it from the gateway's own stores:

- **What an image is made of** (its manifests, its config, its layers) is in
  `BlobStore`, by its digest
  ([ADR-0003](../adr/0003-content-addressed-bead-store.md)).
- **A repository's tags, and which contents it holds**, are in `TrustStore`
  ([ADR-0029](../adr/0029-oci-per-repo-membership-boundary.md)).

Both are in the volume the gateway keeps ([Persistence](#persistence)), so an
image outlasts the gateway's restart.

### Read an image

A read takes no lease. Whoever reaches the gateway reads what its registry
holds, the list of its repositories included.

```sh
docker buildx imagetools inspect 127.0.0.1:8787/cloister/router:1.0
```

### Push an image

Each request of a push needs a lease whose scope covers `oci:write:<name>`, the
repository's name. An OCI client signs none, so it pushes through the harness
shim, which signs for it and relays each of the gateway's answers once its
receipt verifies
([ADR-0040](../adr/0040-harness-in-cloister.md), amended three times
2026-12-26).

So the gateway needs two settings, each an env row of cloister-router in
`cluster.toml`: the authority whose leases it admits
([CA bundle unavailable](#ca-bundle-unavailable-503-from-mcp)), and the key it
signs receipts with
([how to make one](../../GETTING-STARTED.md#10-hardening-for-prod)), which
compose reads from the variable its secret names:

```toml
[[bundles.external.env]]
name = "INTERLACE_ROOT_PUBKEY"
value = "<notme's current public key>"

[[bundles.external.env]]
name = "RECEIPT_SIGNING_KEY"
secret = "RECEIPT_SIGNING_KEY"
```

Then start a shim for the one repository. The program it asks for a certificate
prints one of the scope `oci:write:cloister/router`
([Run it](../../src/harness-shim/README.md#run-it)), and the key it is given is
the public half of the gateway's receipt key
([what it checks](../../src/harness-shim/README.md#what-it-checks)):

```sh
export CLOISTER_BASE_URL=http://127.0.0.1:8787
export HARNESS_SHIM_SURFACES=oci
export HARNESS_SHIM_CERTIFICATE_COMMAND=/usr/local/bin/print-lease-certificate
export HARNESS_SHIM_RECEIPT_KEY="<the base64 of the gateway's receipt public key>"
node src/harness-shim/main.ts
```

Push to the shim's address as to any registry. This copies an image from
another one:

```sh
docker buildx imagetools create \
  --tag 127.0.0.1:8799/cloister/router:1.0 \
  ghcr.io/example/router:1.0
```

The image keeps its digest: the registry stores the manifest a client sends,
byte for byte, and serves it so. An image that is an archive, as `task image`
writes one (`cloister.tar`), takes a client that reads archives, such as
`crane push`.

The client is a process on this machine, since the shim listens on its
loopback. `docker push` is not one: it asks the Docker daemon, which makes the
push, so it reaches the shim only where the daemon shares that loopback.

Stop the shim once the image is pushed. While it runs, every program on this
machine that reaches its port pushes with its certificate.

| What the client is told | Why | What to do |
|---|---|---|
| 401 `DENIED` | The registry does not admit the request: the certificate names another repository, say, or another authority issued it | Read the reason in the gateway's log (`"target":"lease_gate"`) |
| 413 `BLOB_TOO_LARGE` | A blob is at most 256 MiB, and a manifest 16 MiB | Build the image with smaller layers |
| 502 `shim_receipt_refused` | The gateway's answer carries no receipt, or one that does not verify against what the shim is given | Give the gateway a receipt key, and the shim its public half, epoch and fingerprint ([what it checks](../../src/harness-shim/README.md#what-it-checks)) |
| 503 `shim_receipt_key_unset` | The shim was given no receipt key | Set `HARNESS_SHIM_RECEIPT_KEY` |

## See also

- [ADR-0009](../adr/0009-compute-substrate-portability.md) — substrate
  portability framing + the 2026-05-10 architectural commit
- [ADR-0011](../adr/0011-hypervisor-bundle-boundary.md) — tier
  classification
- [ADR-0005](../adr/0005-internal-wire-leyline-net.md) — internal wire
  + intra-cluster plain-capnp amendment
- [`manifest/cluster.capnp`](../../manifest/cluster.capnp) — schema
- [`cluster.toml`](../../cluster.toml) — the default cluster's declaration
  (ADR-0025)
- [`cli/lib/cluster/emit-compose.mjs`](../../cli/lib/cluster/emit-compose.mjs) — the
  first emitter
