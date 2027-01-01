---
title: "ADR-0078: A bundle's needs are declared once, and every placement provides each one or refuses"
status: Accepted (2026-11-21)
date: 2026-11-21
tags: [placement, microvm, compose, workspace, state, listener, tenancy, isolation, confinement, no-exemptions, fail-closed]
tracking-bead: cloister-ca2582
relates_to:
  - 0013-slice-grant-enforcement.md
  - 0034-multi-tenant-access-spec.md
  - 0050-fs-mediation-approach.md
  - 0062-process-mode-is-an-exemption-not-a-posture.md
  - 0063-execution-v1-is-llo-owned-and-three-structs.md
  - 0069-declared-connections.md
  - 0070-placements-and-channel-strength.md
  - 0071-who-owns-a-running-workload.md
  - 0074-the-graph-is-derived-cluster-toml-holds-intent.md
  - 0075-one-graph.md
  - 0082-one-credential-injection-applied-by-the-vault-as-declared.md
---

# ADR-0078: A bundle's needs are declared once, and every placement provides each one or refuses

## Status

Accepted (2026-11-21), on the owner's direction: no exemptions, and nothing is
lost when a bundle moves placement. The workspace (§3) is the first need this
covers. The rule (§2) applies to every need already declared.

Amended 2026-12-08 (§4): state a bundle keeps across runs is the second.

Amended 2026-12-10 (§5): where a listener listens is its placement's to say,
and a bundle's `args` name it.

Amended 2026-12-21 (§6): a bundle that runs once per tenant is placed only
where each tenant is given an instance of its own.

Amended 2026-12-26 (§5): what this repository runs on its operator's machine
listens on that machine's loopback, the gateway included.

Amended 2026-12-27 (§5): an env row's value names a port's address, as `args`
do.

Amended again 2026-12-27 (§5): a port its program serves on loopback alone says
so, and each placement presents it
([ADR-0091](0091-a-port-served-on-loopback-alone-is-presented-by-its-placement.md)).

Amended 2026-12-28 (§6): a bundle that runs once per tenant has a tenant that
reaches it, or it is refused.

Amended again 2026-12-28 (§1, §9): a `cluster.toml` writes no confinement
grant, wherever its bundle runs.

Amended 2026-12-30 (§7): a cluster's name is one compose takes, a bundle's is a
DNS label, and a scaffold's cluster has a name of its own.

Amended again 2026-12-30 (§1, §9, §10): a bundle that calls hosts outside the
cluster says so, and one that does not has no way out where its placement can
hold it to that.

Amended 2026-12-31 (§1, §11): a bundle whose program needs root says so, and
every other has none of root's rights in its container.

Amended again 2026-12-31 (§3, §11, §12): a manifest asks for no more than its
bundle declares, and its pods are guests of the node they run on.

Amended a third time 2026-12-31 (§10, §13): under Docker, a container that is
kept in its cluster reaches nothing of its engine's host either.

Amended a fourth time 2026-12-31 (§12, §14): a pod holds a token for its
cluster's API server only where its bundle declares that it calls that server.

Amended a fifth time 2026-12-31 (§12, §14, §15): a bundle's manifest holds
nothing that is the whole cluster's, and lets no program of its bundle undo what
holds it.

Amended a sixth time 2026-12-31 (§15): no program leads callers outside the
cluster to a Knative bundle, or has Knative run pods in a `kubernetes` one's
namespace.

Amended a seventh time 2026-12-31 (§15): a Knative bundle's program is given no
right to run a pod in its namespace, where nothing would hold it.

Amended an eighth time 2026-12-31 (§12): a pod's volume is its namespace's, a
claim or an image, and none that its node gets from elsewhere for it.

Amended a ninth time 2026-12-31 (§5): a bundle's `args` and an env row's value
name where a connection is dialled, as they name where a port listens.

Amended 2027-01-01 (§12): a pod takes no place that its cluster keeps for its
own pods, whoever makes it.

Amended again 2027-01-01 (§4): Kubernetes gives a bundle its state by a claim,
which one pod at a time has.

Amended a third time 2027-01-01 (§10, §11): what `cluster lower` writes for
Cloud Run says by which way a bundle leaves there, and as which user it starts.

## Context

Cloister is a hypervisor, and a hypervisor of hypervisors. The gateway runs
Workers in V8 isolates inside workerd. Cloister also places bundles, workerd
ones included, in microVMs through ley-line-open's execution API and libkrun.
The two layers stack: workerd in a microVM keeps its isolates and gains a
kernel boundary. So moving a bundle into a microVM should add a boundary and
take nothing away.

mache showed what happens instead when a bundle's needs are written in one
tier's mechanism:

- Its `cluster.toml` entry said `microvm`, with its listener and its
  `/workspace` path declared as `confinement` grants (`port`, `fs.allow`).
- No placement honoured either one. The compose emitter does not read
  `confinement`, so mache's container was given no workspace. The microVM
  tier cannot apply a host path or a raw listener, so the host runtime refused
  the plan at launch.
- The check that now refuses such grants on a microVM bundle (cloister-ca2582)
  could have been satisfied by deleting them. That would have removed the only
  statement that mache needs a workspace at all.

ADR-0062 made `process` an exemption from the microVM posture rather than a
peer of it. The owner's direction goes one step further: a capability the
microVM tier lacks is engineering to do, not a reason to exempt the bundle.

## Decision

### 1. A need is declared once, on the bundle, in no tier's vocabulary

A bundle states what it needs, whatever runs it:

| Need | Declared as |
|---|---|
| a listener | `[[bundles.ports]]` (ADR-0069); `args` name its address (§5, 2026-12-10) |
| an outbound channel | `[[connections]]` (ADR-0069) |
| hosts outside the cluster | `[bundles.external] outside` (§10, 2026-12-30) |
| the operator's workspace | `[bundles.external] workspace` (§3, new) |
| state kept across runs | `[bundles.external] state` (§4, 2026-12-08) |
| root, in its own container | `[bundles.external] needsRoot` (§11, 2026-12-31) |
| an instance per tenant | `perTenant = true` (§6, 2026-12-21) |
| configuration | `[[bundles.external.env]]` |

`confinement` grants are not needs. They are one tier's enforcement
vocabulary (confinement/v1 §2–§5), and no bundle declares one (§9; until
2026-12-28 this held of a microVM bundle alone).

### 2. Every placement provides each declared need, or refuses by name

When a bundle is placed somewhere, that placement either provides every need
the bundle declares, or refuses the placement and names the need it cannot
provide. It never starts the bundle without one, and the operator never
deletes a need to make a placement accept it. A refusal is a work item: the
engineering that lets the placement provide the need.

### 3. The workspace is a declared need, presented at `/work`

`workspace` on the external facet is `"read"`, `"write"`, or empty (none).
The bundle is given the operator's workspace at `/work`, and its own arguments
name that path.

`/work` because that is where ley-line-open serves a workspace to a microVM
guest (execution/v1, "Workspace delivery"). Every placement presents it at
the same path, so a bundle's arguments do not change with its placement.

| Placement | Provides the workspace by |
|---|---|
| compose | a bind mount at `/work`, from `${CLOISTER_WORKSPACE:-.}`, read-only for `"read"`. The default is the directory holding the compose file. The bundle runs as the workspace's owner (below). |
| microvm | ley-line-open's workspace share, opened only for a run started with a RunSpec and RunGrant naming the tree's store root (ADR-0063). Cloister does not issue those yet (cloister-dc4a53), so the plan carries `workspaceAccess`, and the host runtime's `validate` and `run` refuse it by name until it does. |
| kubernetes, knative, cloudRun | not lowered: a volume is a decision for the operator's manifest, which reaches a node's directory by a claim (§12). Checked placements are not changed by this. |

A write is a write in compose. In a microVM it is a proposal against the
store, validated on commit (ADR-0050).

**Amended 2026-12-27: under compose, a bundle given the workspace runs as the
workspace's owner.** A bind mount keeps each file's owner and modes, and an
image's own user owns none of the operator's. On Linux, mache's and rosary's
could write only where every user may, and read nothing their operator keeps to
themselves: compose presented the workspace and did not provide it (§2).

- **The compose file leaves the user to a variable**, `user:
  ${CLOISTER_WORKSPACE_USER:-}`, on each service it gives the workspace. The
  file is the same on every machine, and who owns the workspace is not. Empty,
  the image's own user runs, as it did.
- **`cloister cluster up` gives the variable**, as whichever user of a
  container is the workspace's owner. It asks compose where the workspace is
  and whether the operator has named a user, who is then the one (`config`:
  compose reads a `.env` file beside its own too). It asks the engine what its
  containers' users are to this machine (`info`):

  | The engine | A bundle given the workspace runs as |
  |---|---|
  | gives its containers this machine's users | the workspace's owner, by their number |
  | is rootless, where a container's root is whoever runs the engine | `0:0`, where the workspace is theirs; refused where it is not |
  | remaps its containers' users (`userns-remap`), so none of them is the owner | refused |
  | runs on another kernel than this machine's, in a virtual machine | its image's user: the engine's file sharing says who may write |

- **What `up` cannot choose it refuses by name**, before it looks for an image,
  and it names the variable: an engine that does not say, a workspace that is
  root's, and a bundle that also keeps state in a volume, which is its image's
  user's.

Each row was tried on a real engine on 2026-12-27 but the last, which no CI
runner here has. Not whoever runs `up`: `sudo` would leave root's files in its
operator's checkout, and the owner may write what they own. Not a group the
image's user is put in: most checkouts let only their owner write.

What this gives up: on an engine whose containers have this machine's users,
such a bundle's process has its operator's own number, where it had one that
owns nothing here. Its container alone keeps it from the rest of what they own.
A rootless engine gives no container this machine's users, and an operator who
wants another user names one and gives it the directory.

### 4. Amendment (2026-12-08): state kept across runs is a need, given at `/data`

Until this amendment, compose gave state by name. It mounted a volume into
the one bundle named `cloister-router`, and one into each tenant's instance
of every `perTenant` bundle whether it kept anything or not, at a path a
cluster-wide `[storage]` table named. No other placement gave state, and
nothing refused for want of it: a microVM placement of the gateway would have
started it on a root discarded when the run ends, which is an empty Durable
Object store and, with it, a master signing key it never had (ADR-0018). A
bundle that keeps state and is not named `cloister-router` was given none
under compose either.

`state` on the external facet names the state the bundle keeps across runs.
Empty means none, and a bundle that declares none is given none. Every
placement gives it at `/data`, or refuses by name (§2):

| Placement | Gives the state by |
|---|---|
| compose | a named volume of the state's name, mounted at `/data`. Under `CLOISTER_DO_BIND`, the directory of that name under the directory it names. |
| microvm | ley-line-open's `guestState` (confinement/v1, ley-line-open#600): a namespace mounted read-write at `/data`. The ley-line-open this cloister pins has none, so the launch plan refuses the bundle by name until a pin does. |
| process | nothing: a process the host runtime starts runs on the host's filesystem, so the launch plan refuses it by name. |
| kubernetes | a claim of the state's name in the bundle's namespace, mounted at `/data`, which one pod at a time has (amended 2027-01-01, below). |
| knative, cloudRun | not lowered: refused when cluster.toml is parsed. |

`/data` because that is where ley-line-open mounts a guest's state, so a
bundle's image reads its state at one path whatever places it.

The name is the state's, not the bundle's: renaming a bundle keeps its state,
except on Kubernetes (below). It is a DNS-1123 label, which a compose volume, a
ley-line-open namespace and a Kubernetes claim all admit. One state is kept by
one bundle: two processes writing one SQLite store corrupt it, and ley-line-open
admits one guest per namespace. A `perTenant` bundle keeps one per tenant,
`<state>-<tenant>`.

`[storage]` is retired. The parser refuses it, and names, for each store the
retired rule gave, the line that keeps it: `state = "cloister-do"` for the
gateway, `state = "cloister-do-<bundle>"` for a `perTenant` bundle. Those
keep the volumes it gave, under the names they have. Nothing is lost moving:

- The gateway declares `state = "cloister-do"`. Compose mounts the same volume
  at `/data`, and `config.capnp` keeps the store at `/data`, where it kept
  `/data/do`. The volume's root holds the store either way.
- A compose file written before this, run with the new image, would mount the
  volume at `/data/do` and leave `/data` to the image. The image makes
  `/data/do` an empty file, and a runtime refuses to mount a directory onto a
  file, so that run fails to start instead.
- Under `CLOISTER_DO_BIND` the retired rule kept the gateway's store in
  `<dir>/cloister-router`, and a tenant's in `<dir>/<bundle>-<tenant>`.
  Compose refuses to start an instance whose old directory exists and whose
  state's does not, naming the `mv` that keeps it.
- A host run keeps its store where it did: `/data/do`, or the directory
  `CLOISTER_DO_PATH` names (ADR-0023).

Held by lint Inv 20 (every disk the gateway's workerd writes lies at or beneath
`/data`, and the bundle whose workerd it is declares state),
`lint/test/image-state.test.mjs` (the Durable Object store is `/data` itself,
the image's `/data` is its user's directory, and `/data/do` an empty file),
and `cli/test/cluster/state.test.mjs`. These replace `lint:paths`, which
matched the text of three files for one path.

**Amended 2027-01-01: Kubernetes gives a state by a claim.** Until now the
parser refused `state` in an environment that places the bundle `kubernetes`. So
a database that is a container in a kind cluster, and Cloud SQL's in production
([ADR-0069](0069-declared-connections.md) §1), had nowhere to keep its rows, and
the gateway, which declares a state, could not be placed there at all
([ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md) §4).

For a bundle that declares `state = "orders"`, `cloister cluster lower` writes:

- a claim (`PersistentVolumeClaim`) named `orders`, in the bundle's namespace,
  of the access mode `ReadWriteOncePod`. It asks for 1 GiB, and its operator
  writes how much the environment needs;
- the same Deployment or Job as for a bundle with no state, whose container has
  the claim at `/data`. The Deployment's strategy is `Recreate`;
- a group for the pod (`fsGroup`), to which the kubelet gives the volume. A new
  disk's root directory is root's, and a program that is not root could not
  write there.

**One pod at a time has the claim.** Two processes that write one store corrupt
it, and what makes a bundle's pods does not keep them apart by itself. This is
what a program did that writes five times a second, and that takes several
seconds to end, on kind with Kubernetes 1.37.0, 1.34.0 and 1.32.2 alike:

| What makes the pod | The claim's mode | Its pod is deleted | Its template changes |
|---|---|---|---|
| a Deployment, by its default | `ReadWriteOnce` | two wrote at once, for over 5 s | two wrote at once, for over 5 s |
| a Deployment, by its default | `ReadWriteOncePod` | one at a time | the next pod waits for good, and the last runs on |
| a Deployment, by `Recreate` | `ReadWriteOnce` | two wrote at once, for over 5 s | one at a time |
| a Deployment, by `Recreate` | `ReadWriteOncePod` | one at a time | one at a time |
| a StatefulSet of one replica | either | one at a time | one at a time |
| a Job, by its default | `ReadWriteOnce` | two wrote at once, for over 14 s | |
| a Job, by `podReplacementPolicy: Failed` | `ReadWriteOnce` | one at a time | |

By `ReadWriteOncePod` the cluster itself holds it, whoever makes a pod. So that
is what cloister writes.

**It is a Deployment, as without a state.** Google advises a StatefulSet for a
`ReadWriteOnce` volume, "because the default Deployment strategy creates a
second Pod before bringing down the first Pod" ([Persistent volumes and dynamic
provisioning](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/persistent-volumes)).
`Recreate` is the other strategy, and it does not. Two things count against a
StatefulSet here, both tried on those three:

- a bundle that comes to declare a state, or gives one up, would get a workload
  of another kind. `kubectl apply` leaves the old one, and both run. A
  Deployment is changed in place;
- a StatefulSet that was given an image that is not there, or a command that
  fails, stays with that pod once the right manifest is applied again, until
  somebody deletes it. (One whose `podManagementPolicy` is `Parallel` does not.)
  A Deployment by `Recreate` gets over both by itself.

**`cloister cluster k8s` holds a manifest to the same**, whoever wrote it. It
refuses one in which the bundle's own container does not have the claim of that
name at `/data`, or may not write there. It refuses a Deployment that starts its
next pod before it ends the last, and a claim whose mode lets two pods have it,
unless what makes the bundle's pod runs one at a time: a StatefulSet of one
replica, a Job by `podReplacementPolicy: Failed`, or a Pod by itself. Each
refusal says what to write. A claim that a StatefulSet makes for its pod
(`volumeClaimTemplates`) counts by the name it is given. A claim that none of
the bundle's files has is not read, so that is said, and `--fail-on unknown`
refuses it. A claim that the bundle does not declare is its operator's.

What this does not give:

- **A bundle that is renamed does not keep its state here.** Its namespace has
  its name, so its claim there is a new one. The
  [guide](../deployment/cluster-in-a-pod.md#a-bundles-state-on-kubernetes) says
  how its volume is moved.
- **A claim begins empty.** Docker and podman fill a new volume with what the
  image has at that path.
- A claim never asks for less than it has, and keeps the mode it was made with.
- Another pod of the bundle's manifest that has the claim by another mode is its
  operator's.
- `inspect` does not compare a plan's volumes with the declared state yet.

Rejected:

- **A size in `cluster.toml`.** The manifest has a field for it, and how much is
  kept differs by environment (ADR-0070 §2).
- **A StatefulSet's own claim.** It is named for the workload and the pod's
  number, and not for the state.

Held by `cli/test/cluster/manifest-state.test.mjs`, and in CI on a real cluster:
a bundle in `test/e2e/lowered-kind` finds what it wrote after its pod is deleted
and after its template changes, and no two of its pods write at once.

### 5. Amendment (2026-12-10): a listener's address is given by its placement, and `args` name it

A bundle that listens on TCP is told where by its own arguments, and until
this amendment it wrote the address there itself: mache's `--http
127.0.0.1:7532` here, `localhost:7532` in three recipes. Which address is
right is not the bundle's to know. It depends on who may reach the port, and
on how the placement carries them to it:

| Placement | A peer reaches the port | So the process listens on |
|---|---|---|
| microvm | through the runner, which presents it at the guest's `127.0.0.1` (confinement/v1 §6, `guestPort`) | the guest's loopback |
| compose, in another bundle's network namespace (`sharesNetworkOf`, ADR-0075 §8) | from that bundle, at `127.0.0.1` | loopback |
| compose, on a network of its own | from each bundle on a network it shares, by name | every address of its container |
| kubernetes, knative, cloudRun | through the platform, at the address of its pod or instance | every address of its pod or instance |
| the dev launcher (`task cluster:dev`) | from the other processes on the host, at `127.0.0.1` | loopback |

So an address written in `args` is right in some placements and wrong in
the others. `127.0.0.1` cannot be reached under compose on a network of its
own, or in a pod; Cloud Run's container contract says the ingress container
"must listen for requests on `0.0.0.0`" and "should not listen on
`127.0.0.1`". `0.0.0.0` in a bundle that shares the gateway's namespace is a
listener on every network the gateway is on, which bundles that declare no
connection to it can reach. And the number was written twice, in the port
row and in `args`: changing one left the process listening where no peer
dials.

`args` name a TCP port's address instead, by the port's name, and every
placement gives it:

| In `args` | Becomes |
|---|---|
| `${CLOISTER_ADDR_<port>}` | `<host>:<number>` |
| `${CLOISTER_HOST_<port>}` | `<host>` |
| `${CLOISTER_PORT_<port>}` | `<number>` |

`<number>` is the port's own number, which the process listens on wherever
it runs. A placement that is dialled on another number (ADR-0074 §7) maps
that one to it. `<host>` is:

- `127.0.0.1` where nothing outside the process's network namespace may
  reach the port: its `expose` is `"none"` in that placement, or the bundle
  is a microVM guest, shares another bundle's namespace under compose, or
  runs on the host under the dev launcher;
- `0.0.0.0` elsewhere: under compose on a network of its own, and on
  kubernetes, knative and cloudRun.

`0.0.0.0` is IPv4's. The networks these placements give a bundle are IPv4:
compose's as cloister writes them, and a cluster's unless it is set up for
IPv6. A placement on an IPv6-only network would give `::`, and is an
amendment when cloister lowers one.

One function gives the addresses (`listenAddresses`,
`cli/lib/cluster/connections.mjs`), and the one start every placement lowers
takes them (`startOf`): the compose file, the kubernetes and knative
workloads, a microVM's launch plan, the dev launcher, and `inspect`, which
holds what a workload is started with to them.

The tokens are read in `args` only (since 2026-12-27 in an env row's value too,
and since 2026-12-31 four more name a connection, below). There `${CLOISTER_`
begins one of them and nothing else: the parser refuses an argument where it
begins any other text, and a token that names no port of the bundle, or a port
served on a unix socket, which has no host or number. It refuses `${CLOISTER_`
in `entryPoint`, and in an env row's name, value and path, where nothing reads
it. So a token cloister gives later changes the meaning of no declaration that
parses today. Any other `$` in `args` is passed as written.

The names and the interpolation are Nomad's: a task names its port's
address `${NOMAD_ADDR_<label>}`, `${NOMAD_IP_<label>}` and
`${NOMAD_PORT_<label>}` in its arguments.

Nothing is lost moving. mache declares `--http ${CLOISTER_ADDR_mcp}`, and
each placement it has gives it `127.0.0.1:7532`, what its `args` wrote
before: compose in the gateway's namespace, and a microVM, where the runner
presents the port. mache listens only on loopback: its `serve` refuses any
other address (ADR-0075 §16). So a placement that gives it every address,
compose on a network of its own or a pod, is one it cannot run in yet. There
it now stops at start, naming the address, where the loopback address its
`args` wrote would have started it where no peer reaches it. Running it
there is the work ADR-0075 §16 leaves open: mache serves on a socket, or a
relay in its namespace presents its port. *The second is done under compose
(2026-12-27, below).*

Two alternatives were rejected:

- **Every bundle listens on `0.0.0.0`.** A bundle that shares another's
  namespace would then be reachable on every network that one is on.
- **The placement sets a variable the process reads.** Kubernetes expands
  `$(NAME)` in a container's arguments from its variables, but compose
  expands its own file, from the shell that runs it, and a microVM's launch
  plan passes arguments as written. One substitution, made where each
  placement's start is written, gives every placement the same answer.

Held by `cli/test/cluster/listen-addresses.test.mjs`, and by each
placement's own tests of the start it writes.

**Amended 2026-12-26: a run on this host listens on its loopback.** The table
gives the dev launcher's bundles loopback, and other runs of this checkout on
the operator's machine listened on every address of it:

- `task serve:local` runs the gateway's workerd here, not in a container. The
  config it serves writes each socket at every address (`*:<port>`, ADR-0090
  §2), which is right in the container a placement gives it, and it was given
  no other. It is a run on this host, so it gives each TCP port of the
  gateway's host the address the dev launcher gives a bundle's
  (`hostAddresses`), on workerd's command line, `--socket-addr`, as it gives
  each peer's.
- `task image:run`, `dev/integration-test.sh` (gone since 2026-12-27) and the
  guide's `docker run` published a container's port with no address, which is
  every address of the host. Each names 127.0.0.1, as the compose file does
  (`PUBLISH_ADDRESS`).
- `dev/stub-companion.mjs` listened with no host, which Node reads as every
  address.

An operator who wants another address says so: the last `--socket-addr` for a
socket is the one workerd takes, and `task serve:local` hands on what follows
`--` last; `task image:run -- -p <address>:<port>:8787` publishes another.

`lint/test/server-addresses.test.mjs` holds every script this repository
tracks to it. Each call of Node's `listen` writes a host or a unix socket's
path, and outside the tests the host is 127.0.0.1. One script is listed as
listening elsewhere, `cli/lib/ports.mjs`: it asks whether a port is free by
binding it, for a moment, at each address a server might hold it at. No tracked
`wrangler.toml` moves `wrangler dev`, whose own default is `localhost`.
`dev/test/serve-local.test.mjs` starts the launcher on this checkout's cluster
and asks the gateway at another address of this host, and `dev/test/` holds
what the image's run and the integration script give docker.

**Amended again 2026-12-26: so does a Worker whose config is another
repository's.** `wrangler dev` listens where its config's `[dev]` says: `ip` for
the Worker, and `inspector_ip` for its debugger. The configs this repository
tracks move neither, as the check above holds. Two launchers start a Worker on a
config another repository keeps, which may name every address, to serve the
Worker from a container for instance: a run, each companion Worker, and
`task cluster:dev`, notme's. Each now says where the Worker listens, by flags
wrangler reads before the config: `--ip 127.0.0.1`, and `--inspector-ip
127.0.0.1` from the release that takes it, 4.61.0. One before it has its debugger
listen there by itself, and ends at a flag it does not know. `task cluster:dev`
tells the gateway's Worker too, as it gives every bundle it starts this host's
loopback.

Nothing is lost by it. The gateway reaches a companion through wrangler's
registry, by the Worker's name, wherever the Worker listens, and a run waits for
one at 127.0.0.1.

Told so, the pinned wrangler (4.91.0) opens no port anywhere else: started on a
config that names every address for both, it listened at `0.0.0.0` on three
ports, the Worker's, its debugger's and one of its choosing, and with the flags
on `127.0.0.1` alone (read from the kernel's table of sockets, 2026-12-26).

One function writes the flags (`listenArgs`, `cli/lib/dev/wrangler-listen.mjs`).
`cli/test/harness/run-wrangler.test.mjs` starts the pinned wrangler on a config
that names another address of this host, told nothing and then told where, and
asks at both addresses. `cli/test/harness/run-ends.test.mjs` and
`dev/test/cluster-dev.test.mjs` hold what each launcher gives.

**Amended 2026-12-27: an env row's value names it too.** Some programs are
told where to listen by a variable. rosary takes its HTTP port from `--port`,
and the address from `RSRY_BIND`, which is `127.0.0.1` when nothing sets it
(rosary:src/serve/mod.rs). Its `args` could name the number, and nothing in
its declaration could name the address but the address itself, which is right
in some placements and wrong in the others, as it was in `args`.

So a row's value takes the three tokens an argument takes, and each placement
gives them what it gives an argument: `rowValue` stands beside `startOf`, and
both are given the one `listenAddresses`. The parser holds a value to an
argument's rules, and refuses the same three things in it: `${CLOISTER_` where
no token begins, a port the bundle does not declare, and one served on a unix
socket. It still refuses `${CLOISTER_` in `entryPoint` and in a row's name and
path, which nothing reads. No declaration changes meaning, since the parser
refused the prefix in a value until now.

This is not the variable rejected above. There the placement would have set
one of cloister's choosing, for `args` to read by whatever expansion the
placement has. Here the declaration says which variable its program reads, and
cloister writes the address into it where it writes the placement's start.

Whatever gives a row's value, or holds a workload's variable to one, takes it
from that function: the compose file, the kubernetes and knative workloads, a
microVM's launch plan, `inspect`, `task cluster:dev`, `task serve:local`, and
the check CI makes of a running container's environment
(`dev/process-values.mjs`).

Held by `cli/test/cluster/listen-addresses.test.mjs`, which takes one bundle
through the compose file, both workloads and the launch plan, and by the tests
of the other four.

**Amended again 2026-12-27: a port its program serves on loopback alone says
so.** Which address a process listens on is its placement's to say, but some
programs take only one: mache serves on loopback and refuses any other. Its port
declares that (`loopbackOnly`,
[ADR-0091](0091-a-port-served-on-loopback-alone-is-presented-by-its-placement.md)),
and each placement gives it `127.0.0.1` and presents the port to the bundle's
peers. So the table above changes in one row and gains none: no bundle runs in
another's network namespace, and compose runs a relay beside such a bundle, which
listens at the port's number on every address and hands each request to the
program on loopback. The relay has the port's number, so the program is given
another, and `<number>` is the port's own in every placement but that one. A
placement that presents no such port refuses it.

**Amended 2026-12-31: a text names where a connection is dialled too.** A row
bound to a connection gives a program one variable that holds one URL (ADR-0074
§7). Some programs take an address in another form: a host and a port in two
variables, an argument, or an address inside a text of their own, as a
database's `app@tcp(<host>:<port>)/shop`. A declaration could only write the
address itself there, which is right in one placement. In
`tools/dolt-grpc-demo/`, `orders` was given `-db 127.0.0.1:3306` by a microVM's
`cluster.toml`, and `-db dolt.dolt.svc.cluster.local:3306` by a manifest written
by hand for a pod. A row bound to a connection whose protocol has no URL form
was refused, with the advice to write a literal value for that placement.

So an argument and a row's value take four more tokens, each with the name of
one of the bundle's connections:

| In `args` or a row's `value` | Becomes |
|---|---|
| `${CLOISTER_CONNECTION_URL_<connection>}` | `<scheme>://<host>:<number>`, what a row bound to the connection holds. On Kubernetes and Knative `:<number>` is left out where the scheme implies it |
| `${CLOISTER_CONNECTION_ADDR_<connection>}` | `<host>:<number>` |
| `${CLOISTER_CONNECTION_HOST_<connection>}` | `<host>` |
| `${CLOISTER_CONNECTION_PORT_<connection>}` | `<number>` |

`<host>` and `<number>` are where the bundle dials the connection's target in
that placement:

| Placement | `<host>` | `<number>` |
|---|---|---|
| compose | the name the target has on the network the two share | the target port's own |
| kubernetes, knative | the cluster DNS name of the target's Service | the one the target's placement row gives the port, else the port's own |
| microvm | the guest's `127.0.0.1` | the one the runner presents the grant at (`guestPort`) |
| the dev launcher (`task cluster:dev`) | this host's `127.0.0.1` | the target port's own |

The text around a token is the declaration's, and is the same in every
placement. The address differs, and the declaration holds its name alone.

The parser refuses what no placement could give:

- a connection that the bundle does not declare;
- one that reaches a port served on a unix socket in some environment, which has
  no host or number. A row with `connection` holds the socket's path;
- the URL of a protocol that has none;
- a connection in the text of a bundle that names a Worker, whose connections
  are bindings (ADR-0075 §14).

It refuses a row bound to a connection whose protocol has no URL form too, and
says which text to write in its place. A row that every environment reads from a
secret holds what its operator wrote, so it stays. So does one whose connection
reaches a socket in some environment. No declaration changes meaning: until now
the parser refused `${CLOISTER_` where it began no port's token, and no
placement could give such a row an address.

A row bound to a connection and a token are written by one function
(`rowValue`), from one account of where things are in a placement (`Addresses`).
So a value that is a connection's URL and a path is what a row bound to that
connection holds, in every placement. `inspect` reads such a text back in its
pieces (ADR-0074 §7).

Rejected:

- **kubelet's `$(NAME)`**, with the host and the port set as variables for the
  arguments to read. Kubernetes alone expands it.
- **A shell in the image** that takes the URL apart. An image may hold none, and
  what the program is started with would be a script's to say.
- **One token for ports and connections alike.** A port and a connection of one
  bundle may have one name.
- **A binding in place of a whole argument.** An address inside a text would
  still have no place.

Held by `cli/test/cluster/dialled-addresses.test.mjs`, which starts one bundle
through compose, Kubernetes, Knative and a microVM at once, by
`cli/test/cluster/bundle-start.test.mjs`, which reads back what a placement
writes for any text, and by the tests of `inspect` and of the dev launcher. In
CI, on real engines: a Job in `test/e2e/lowered-kind` connects to the address in
its argument, a pod in `test/e2e/lowered-knative` asks for a page at a host and
a port given apart, and a container in `test/e2e/compose-hold` asks for one at
both inside a text.

### 6. Amendment (2026-12-21): an instance per tenant is a need

`perTenant = true` says a bundle runs once per tenant: each tenant that
reaches it is given an instance of its own, so no tenant reaches another's
(ADR-0034). Until this amendment only compose read it. Every other placement
started the bundle once, every tenant reached that one instance, and nothing
refused: the boundary the bundle declared was dropped without a word.

Every placement gives each tenant an instance of its own, or refuses by name
(§2):

| Placement | Gives each tenant an instance by |
|---|---|
| compose | a service per tenant that reaches the bundle, `<bundle>-<tenant>` (`tenantInstances`). Each binds its socket, if it serves one, in a directory of its own (ADR-0075 §12), and keeps a state of its own if the bundle declares one (§4 above). |
| microvm | nothing yet: `cluster up` starts one guest per bundle. Refused when cluster.toml is parsed, including the placement that `executionMode = "microvm"` gives a bundle with no placement row. A guest per tenant, each with a channel directory of its own, is the engineering. |
| kubernetes, knative, cloudRun | nothing yet: each runs the bundle as one workload, behind one address. Refused when cluster.toml is parsed. A workload per tenant, each admitting only the callers whose connection names its tenant, is the engineering. |

A launch plan starts one instance, whatever places the bundle, so
`runtime plan` refuses a `perTenant` bundle too.

**Amended 2026-12-28: a bundle that runs once per tenant has a tenant.** Compose
named an instance for each tenant that reaches the bundle, and wrote one that no
tenant reaches as a single service of the bundle's own name, as it writes a
bundle that runs once. Such a bundle is refused when cluster.toml is parsed. A
tenant reaches it as ADR-0075 §12 has it: the binding of its `tenantDispatch`
row names an env row bound to a connection to the bundle. The refusal says which
of the two there are. One function answers which tenants reach a bundle, for the
check and for the compose file (`placedTenants`,
`cli/lib/cluster/connections.mjs`), so what passes has an instance to run.

Held by `cli/test/cluster/per-tenant-placements.test.mjs`.

### 7. Amendment (2026-12-22): a compose file names nothing outside its project

A compose file's `name:` is its cluster's `[metadata].name`, and compose
scopes what the file names by it: the volume a state is kept in (§4) is the
project's, `art-default_cloister-do` for this repository's cluster, and so is
each network and each service. One field of a compose file is not scoped:
`container_name` names a container on the whole engine. Until this amendment
the compose file named each container `cloister-<service>`, so two clusters
on one engine whose bundles share a name could not both run: the engine
refused the second cluster's container, because its name was taken. The
tests that ran several clusters on one engine gave each bundle a name of its
own to get past that.

The compose file names no container, and compose names each one within its
project, as it names the rest. What one cluster's file names is its own,
except what its declaration names on the host: the host port each edge port
is published on ([ADR-0075](0075-one-graph.md) §6), which one cluster holds
at a time. A container is found by its project and its service: through
compose (`compose ps` of the file), or by compose's labels for the two, as
`cluster up` reads the containers of its last run (`previousRecords`,
`cli/lib/cluster/compose-up.mjs`).

*Amended 2026-12-30:* compose takes a project's name from
`COMPOSE_PROJECT_NAME`, in its environment or in a `.env` file beside the
compose file, before the `name:` the file gives. So with the variable set,
compose ran a cluster as another project than the one whose containers `cluster
up` read. Each compose command `cluster up` and `cluster down` run now names the
project (`-p`, `composeArgs`), which compose reads before either, and so does
the one `up` prints for an operator to run.

*Amended again 2026-12-30:* a name is held where it is declared. Compose takes
for a project lower-case letters, digits, hyphens and underscores, the first a
letter or a digit. It refuses any other given with `-p`, and changes one it
reads from a file without saying so. It ran a cluster named `My Shop` as the
project `myshop`, and such a cluster no longer started once each command named
the project. So the parser refuses a `[metadata].name` compose does not take,
and says how a cluster that has run keeps its state. A bundle's name is a DNS
label, since every placement names what it makes for a bundle after the bundle.
It was held to that only where a connection touched the bundle, one of its ports
was exposed, or it was placed `kubernetes` or `knative`. Both rules are
`assertNames`'s (`cli/lib/cluster/names.mjs`).

Two other rules were considered. To change a name as compose does would make two
clusters one project where their names differ in what is dropped, and the file
would not say which project runs. To hold a cluster's name to a DNS label as
well would refuse `my_cluster`, which runs as it is, and a cluster given another
name starts with no state.

A scaffold's cluster has a name of its own. `cloister init` left the recipe's
name in it, so two scaffolds of one recipe were one project, with one state
between them, though `--port` was there to run them side by side
([ADR-0069](0069-declared-connections.md) §2, amended 2026-12-09). It now names
the cluster after the scaffold's directory, as npm, cargo and compose name a
project, or as `--name` says. With `--force` it keeps the name of the cluster
that is there, as `npm init` keeps a package's, since the state is kept under
that name.

Held by `cli/test/cluster/emit-compose.test.mjs`, which holds that the file
names no container, by `cli/test/cluster/names.test.mjs` and
`cli/test/cluster/cli-init.test.mjs`, and by CI's compose-hold job, which starts
a second cluster, whose bundle is named as a running cluster's is, beside it,
runs each of its commands with `COMPOSE_PROJECT_NAME` set to a name no cluster
there has, and asks the compose of each engine which names it takes
(`dev/compose-up-images.mjs`).

### 8. Amendment (2026-12-27): a run starts from its image and its declared state

§4 gives a bundle the state it declares, and one that declares none is given
none: what a bundle writes anywhere else ends with its run, as the schema says
of the field. One placement did not hold it. Compose starts a container that
has ended again as it was left, with all that its program wrote there.

So under compose alone a program met what its last run had left. Ley-line-open's
daemon keeps a file under `/tmp` that names the process its arena belongs to. In
a container that is process 1 each time, so a daemon that was killed and started
again in the same container read that its arena belonged to a process that runs,
itself, and ended (watched in CI on 2026-12-27, ley-line-open v0.32.0). mache
makes a database under `/tmp` at each start and removes none.

`cloister cluster up` removes each of the cluster's containers that does not run
before it starts compose, and compose makes a new one from the image. A declared
state is in a volume, or a directory of the host's, and is kept. A container
that runs is left as it is. (*Amended 2026-12-30:* one of a service the file no
longer names is removed though it runs, and so is one on a network the file no
longer names, [ADR-0071](0071-who-owns-a-running-workload.md).)

| Placement | What a bundle's next run starts from |
|---|---|
| compose | a new container for each that has ended, by `cloister cluster up` |
| microvm | a root and a `/tmp` made for the run (§4) |
| kubernetes, knative, cloudRun | a new container in the place of one that ended |
| process | the host's own filesystem, where what a run writes stays |

Kubernetes does it by itself: on kind, a container that ended and was started
again in its pod found nothing its last run had written but in a volume (tried
on 2026-12-27). What a Cloud Run instance writes ends with the instance
([the container contract](https://docs.cloud.google.com/run/docs/container-contract)).

**What this gives up.** The engine's record of an ended container goes with it,
its log too. So `up` says how each ended, and prints the last lines of the log
of one that failed. And it is `up`'s rule, not compose's: `docker compose up`
run by hand starts an ended container again as it was left, and `docker compose
down` before it removes each and keeps the declared states.

An engine that does not say which containers the last run left is refused, and
nothing starts: whether a program would meet its last run's files is not known.

Rejected:

- **A `/tmp` in memory, as a microVM guest has.** It ends what is under `/tmp`
  alone, and holds it in memory: for this repository's own source the daemon
  keeps about 1.9 GB there (measured in CI on 2026-12-27).
- **`compose up --force-recreate`.** It makes every container anew, the ones
  that run too.
- **Removing them when the run ends.** A machine that loses power, or an `up`
  killed outright, runs nothing at its end.

Held by `cli/test/cluster/compose-containers.test.mjs`, which holds which
containers go, in what order and what is said of each, and by CI's
compose-serves job, which kills each container of the default cluster in turn
and holds that its bundle then serves from another. The order is podman's: it
does not remove a container whose network namespace another has joined, and
docker does (tried on 2026-12-27, Docker 29.4.2 and podman 5.7.0).

### 9. Amendment (2026-12-28): a cluster.toml writes no confinement grant

A confinement grant is no need (§1). A bundle placed in a microVM could not
declare one, nor could a Worker inside another bundle's workerd (ADR-0089 §3).
Every other bundle still could, in `[bundles.confinement]`: the paths, the
hosts, the one listener and the credential source of a confinement/v1 document.
The lint held what the table said to LLO's schema (Inv 11), and no placement
applied it. Compose, Kubernetes, Knative and Cloud Run read nothing of it, and
a launch plan carried it to a host runtime that runs no bundle as a process. So
a table there passed every check and changed nothing. (Tried on 2026-12-28 with
one on each bundle of four clusters, two under compose, one on Kubernetes and
one on Knative: every file rendered was the one rendered without it.)

All but one of its grants say again what a bundle declares as a need:

| `[bundles.confinement]` said | The bundle declares |
|---|---|
| `fs.allow` | the workspace (§3), or the state it keeps (§4) |
| `port` | a `[[bundles.ports]]` row |
| `network.allowHosts`, for another bundle | a `[[connections]]` row |
| `network.allowHosts`, for a host outside the cluster | `outside = "any"`, which names none (§10; nothing until 2026-12-30) |
| `credentialSource` | an env row that names a secret (ADR-0074 §7) |

`cluster.toml` no longer takes the table. The parser refuses one, whatever it
holds and wherever its bundle runs, and says what to write in place of each
grant. The field is retired, as `[[edges]]` is (ADR-0069 §4): capnp keeps it for
its ordinal (ADR-0004), and for its default, which grants nothing. A launch
plan's confinement begins with that default, and `cloister runtime plan` adds
the §6 grants it derives from the bundle's ports and connections. So every plan
is what it was.

**A host outside the cluster** is the one thing no field declares now. Which
ones a bundle may reach is to be declared as a capability (`cloister-1569a0`),
and held by the boundary ADR-0082 names, hooked per placement. The declaration
comes with what holds it. (*Amended 2026-12-30:* that a bundle calls hosts
outside the cluster is declared now, and held. Which ones is not: §10.)

The capability `cloister/confinement/v1` was the same statement made of an
input: one that required it was told that cloister provides it (ADR-0027),
wherever its bundle ran. Cloister provides what every placement gives, and only
a microVM confines a bundle to such a document. So an input that requires it is
refused, as one that requires anything nothing provides is.

Rejected:

- **Refuse the table where nothing applies it, and keep it for a bundle that
  runs as a process.** Nothing runs one, and ADR-0080 ends that placement.
- **Say in the field's description that nothing applies it.** The file would
  still say what its cluster does not do.
- **Apply it under compose.** A container is given the directories its needs
  name and no other, so `fs` would add nothing there, and a compose network
  does not read which host a request is for. What reads that is ADR-0082's
  boundary.

Held by `cli/test/cluster/confinement.test.mjs`: each grant is refused in every
placement, saying what to write, and a launch plan grants only what it derives.

### 10. Amendment (2026-12-30): a bundle that calls out of the cluster says so

§9 left one need that no field declares: a host outside the cluster. Compose
met it for every bundle, unasked, since a container leaves a bridge network for
any address. The gateway's Worker sent what it requested without a binding to
workerd's `internet`, in a cluster whose gateway calls nothing outside too. A
microVM met it for none, so a bundle that calls out failed there, and nothing
said why.

A bundle declares it, as it does any other need:

```toml
[bundles.external]
outside = "any"
```

`"any"` is any address outside the cluster. Empty, the default, is none: a
placement that can hold a bundle to that does, and `cloister cluster graph` says
of each bundle what holds it, or that nothing does.

| Placement | Gives `outside = "any"` by | Holds a bundle that declares none by |
|---|---|---|
| compose | a network of the bundle's own that is not internal, `outside.<service>` | internal networks alone: the engine gives the container no route out, and looks up no name outside for it |
| the gateway's workerd, wherever the rendered config is served | workerd's `internet` as its Worker's `globalOutbound`, which admits public addresses alone | the no-network Worker as its `globalOutbound` ([ADR-0013](0013-slice-grant-enforcement.md)) |
| microvm | nothing: refused when `cluster.toml` is parsed. ley-line-open's broker is the engineering (`ley-line-open-e2c5ce`) | the guest: it is started without socket hijacking (ADR-0070), so it has the channels its connections name, and no other network |
| kubernetes, knative | what the platform gives: its pods leave for any address, and no policy of cloister's holds them | a NetworkPolicy on what its pods may call: the pods its connections reach, and port 53 of any address, where names are looked up ([ADR-0070](0070-placements-and-channel-strength.md) §4, amended 2026-12-30). The cluster's network must enforce it |
| cloudRun | what the platform gives: a workload leaves for any address. One that calls a service inside its project's network leaves by that network, whose operator gives it a way out ([ADR-0070](0070-placements-and-channel-strength.md) §2, amended 2027-01-01) | nothing yet, as the file `cluster lower` writes says. `inspect` reading what a plan says of a workload's way out is the engineering |

The gateway calls out for its vault alone
([ADR-0082](0082-one-credential-injection-applied-by-the-vault-as-declared.md)).
So a cluster whose vault has a service, and whose gateway's bundle does not
declare `outside = "any"`, is refused when it is parsed: the no-network Worker
would answer every call to the service's upstream.

**Which host is not declared yet.** `"any"` is the one value because no
placement holds a bundle to a host by its name: a compose network does not read
which host a request is for. A list would say what cloister does not do, which
is why §9 retired the last one. A named host is an edge, and comes with what
holds it (`cloister-1569a0`, and the boundary ADR-0082 names).

**What compose does not hold.**

- **A bundle whose port is published on the host.** Docker publishes no port
  from an internal network, so the bundle is on one that is not,
  `published.<service>`, and leaves by it. The graph says so. In this
  repository's cluster and each recipe's, the gateway's bundle alone is
  published, and where it declares no way out the config rendered for it holds
  its Worker. For any other, the engineering is a relay that publishes the port
  for the bundle, as one presents a port served on loopback alone
  ([ADR-0091](0091-a-port-served-on-loopback-alone-is-presented-by-its-placement.md)).
- **The engine's host, where the engine runs as root.** A container on an
  internal network reaches what the host serves on every address, at the
  network's own address there. Docker 23 to 29 and podman 5.7.0 each let it when
  they run as root, and Docker 29.10.2 and podman 5.7.0 refuse it when they do
  not. Docker can leave the host no address on a network, by the option
  `com.docker.network.bridge.gateway_mode_ipv4=isolated`. Podman 5.7.0 and Docker
  27.5.1 refuse a network that asks for it, and Docker 24.0.9 and 26.1.4 take it
  and say nothing (each tried on 2026-12-30). The compose file is one for every
  engine, so it does not ask. The file `cluster up` writes for a run could, where
  the engine takes the option, and that is the engineering. (*Amended
  2026-12-31:* it asks by options that every engine tried takes. A container no
  longer reaches Docker's host on an internal network, and still reaches that of
  podman run as root: §13.)

**What Kubernetes does not hold.**

- **Names.** The cluster's name server looks up a name outside for any pod, so a
  name a program asks for leaves the cluster. A host outside is reached at port
  53, since the name server's address is not the same on every cluster and may be
  no pod's. The boundary ADR-0082 names would end both: a bundle that calls
  through it alone needs no other address.
- **A pod's own node, on some clusters.** kind's network lets a pod call the node
  it runs on before kind 0.32, whatever a policy says (ADR-0070 §4).
- **A pod's first moment.** A network may take one to hold a pod that has just
  begun. On kind 0.33.0 each of ten pods reached a host outside until 0.5 to 1.1
  seconds after it began, whether its policy was applied before its workload or
  after (tried on 2026-12-30).

**An internal network has a name no open one had.** Between two bundles it is
`between.<A>.<B>`, and for a bundle no connection joins to another `alone.<A>`.
Both had other names while they were open. Compose finds a network by its name.
Asked for one that is there, open, and is now to be internal, Compose 2.20.3,
2.27.3 and 2.30.3 keep it open and say nothing, with Docker and with podman.
2.33.1 leaves its containers stopped. 2.39.4 and 5.1.3 make it again (tried on
2026-12-30). So a cluster started before this amendment would have been told
that its networks are internal, and kept its way out. A bundle's name has no dot
(§7), so no two ends spell the name of two others. (*Amended 2026-12-31:* they
are `inside.<A>.<B>` and `inside.<A>` now, since what the file asks of them has
changed again. A container on a network that 2.39.4 or 5.1.3 makes again is no
longer found there by its service's name: §13.)

`cluster up` moves a cluster that runs from the old networks to the new. It
stops and removes the containers on the old ones, removes those, and has compose
make both anew ([ADR-0071](0071-who-owns-a-running-workload.md)).

Rejected:

- **Derive it.** Nothing cloister reads says which programs call out: an image
  is opaque, and a producer's `server.json` (ADR-0041) does not say.
- **Say nothing, and give every bundle a way out as before.** Nobody who reads
  `cluster.toml` sees a need that is met unasked, and a bundle that is given the
  operator's source (§3) could send it anywhere.
- **Give a published bundle no way out, by turning off address translation on
  its network.** Tried on Docker: a connection out waits until it times out, and
  a name outside is still looked up. So a program is not told why it fails, and
  the name it asks for leaves the cluster all the same.
- **Note at each `cluster generate` that a bundle declares none.** Most call
  nothing outside, and a note on what is right teaches a reader to skip notes.
  The graph says it when it is asked.

Held by `cli/test/cluster/outside.test.mjs`: the networks each bundle is given,
what is refused, and what the graph says. Inv 22 of `lint:bundle-isolation`
holds each rendered config, which names a network service only where the bundle
whose workerd serves it declares a way out. CI's compose-hold job starts a
cluster in which two of seventeen containers have one, on Docker and on podman,
and has each ask for a host outside, by name and by address
(`dev/compose-hold.mjs`). Its lowered-kind and lowered-knative jobs have pods ask
for one on a kind cluster (`dev/lowered-kind.sh`): of bundles that declare a way
out and of ones that do not, and one that is no bundle's.

### 11. Amendment (2026-12-31): a bundle whose program needs root says so

An engine gives a program that starts as root some of root's rights in its
container, by a list of its own that nobody asked for. Docker 29.4.2 gives it
fourteen, the right to open a raw socket among them, and so does kind 0.33.0.
Podman 5.7.0 gives it eleven, and not that one. A program that starts as another
user can come to root by starting a set-user-ID program of its image's. So a
bundle could rest on a right `cluster.toml` does not say it needs, and lose it
where it is placed next.

A bundle declares it, as it does any other need:

```toml
[bundles.external]
needsRoot = true
```

Its program is then started as root, whatever user its image names, and keeps
root's rights over the files and users of its own container. It may change a
file's owner or mode, reach any file, end any process, and go on as another
user. Every other bundle's program has none of root's rights in its container,
and no way to gain one. It runs as its image's user, or as the workspace's owner
(§3), and where that is root it is root in name alone.

An official database image is one whose program needs it: it starts as root,
gives its data to a user of its own, and goes on as that user. Each image that
this repository's own cluster and its recipes run names a user of its own, so no
bundle of theirs declares it.

**A port below 1024 is asked for by its row.** A program that is told such a
number (§5) keeps the right to listen there, whatever else it keeps. Docker
29.4.2 and kind 0.33.0 let any program listen there and podman 5.7.0 does not,
so without it a bundle would listen on one engine and fail on another.

| Placement | Gives `needsRoot = true` by | Holds every other bundle by |
|---|---|---|
| compose | `user: "0"`, and the rights named below given back to a container that has lost all of them | every right taken from the container, and none to be gained (`cap_drop`, `no-new-privileges`). A tenant's container and a relay's are held so too |
| kubernetes | `runAsUser: 0` and the same rights, in the manifest `cluster lower` writes | every right dropped, no escalation, and the runtime's own filter on system calls, which a pod is given only where its manifest asks |
| knative | `runAsUser: 0`, and the runtime's other rights dropped by their names, since Knative 1.24.0 refuses a Service that gives its container one | as on kubernetes |
| microvm | the guest: its program is root of a kernel of its own | nothing: what a guest's root may do, it may do to that kernel |
| process | nothing: refused when its launch plan is written, since a process of the host's runs as whoever started it | nothing, for the same reason |
| cloudRun | what the platform gives a program whose image starts as root. An image that names another user runs as that one there, which the file that `cluster lower` writes says (since 2027-01-01) | the platform: its containers have none of root's rights over the instance they run on, and escalation is off |

The rights are CHOWN, DAC_OVERRIDE, FOWNER, FSETID, KILL, SETGID and SETUID, and
NET_BIND_SERVICE for such a port (`cli/lib/cluster/privileges.mjs`). A bundle
that keeps some is held to those as every other is held to none.

**What no bundle is given.** A raw socket, a device, a mount or a change to a
network asks something of the kernel that a container shares with its host, and
no field asks for one. A program that needs one belongs in a microVM, whose
kernel is its own.

**The workspace.** A bundle given the workspace runs as the workspace's owner,
so that what it writes there is theirs (§3), and one that needs root is started
as root. So a bundle that declares both is refused when `cluster.toml` is
parsed.

**What tells an operator.** `cluster up` asks the engine which user each image
names. It names the services whose image starts as root and whose bundle does
not declare that it needs root, and says what to declare. It starts them all the
same, since such a program may need nothing of root's. Each manifest `cluster
lower` writes says in its header which its program is.

Tried on 2026-12-31, by `cluster up` on Docker 29.4.2 and podman 5.7.0 and by
`cluster lower` on kind 0.33.0: the official images of PostgreSQL 16, Redis 7,
MariaDB 11, RabbitMQ 4 and nginx each end where `needsRoot` is not declared, and
each serve where it is. memcached's names a user of its own and serves without
it.

A manifest that an operator wrote, or that was lowered before this amendment, is
held to the same (§12). *Added 2027-01-01:* one that keeps back what `needsRoot`
asks for is taken, since that loosens nothing, and `cluster k8s` prints what it
keeps back and the `securityContext` that gives it
([ADR-0074](0074-the-graph-is-derived-cluster-toml-holds-intent.md) §4).

**What is not held yet.** `inspect` does not compare what a plan says of it.

Prior art: Cloud Run gives a container none of root's rights over its instance,
turns escalation off, and has a program that must change its user start as root
([its container contract](https://docs.cloud.google.com/run/docs/container-contract)).
GKE Autopilot gives every workload the runtime's own filter on system calls,
blocks a privileged container by default, and lets a workload have each of the
rights named here
([its security page](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/autopilot-security);
each read on 2026-12-31). Proxmox VE's containers are unprivileged by default
([ADR-0080](0080-the-host-runs-the-platform-every-bundle-is-a-guest.md)).

Rejected:

- **Derive it from the image's user.** `cluster.toml` would not say what a
  bundle is given, and a program that starts as root and needs nothing of it
  would be given root's rights all the same.
- **A list of rights.** They are one kernel's vocabulary (§1). A guest and Cloud
  Run have no use for it, and few operators can check one by reading. A program
  either manages its container's files and users or does not.
- **Refuse an image that starts as root.** That refuses programs that run with
  none of its rights.
- **Take away only the rights no program is known to need.** What is left would
  still be given to every bundle, unasked.
- **Give the rights to the user an image names.** Podman gives a right added
  this way to a program that is not root, and Docker does not (tried on
  2026-12-31).

Held by `cli/test/cluster/privileges.test.mjs`: what each placement writes, that
each service of this repository's clusters keeps none, and what is refused.
`cli/test/cluster/compose-up.test.mjs` holds the services `up` names, and
`cli/test/runtime/emit-host-launch-plan.test.mjs` the guest and the process.
CI's compose-hold job asks the kernel what the first process of each of
seventeen containers may do as root, on Docker and on podman, and has a program
in each try to open a raw socket, change a file's owner and go on as another
user (`dev/compose-hold.mjs`). Its lowered-kind and lowered-knative jobs ask the
kernel the same of pods on a kind cluster (`dev/lowered-kind.sh`).

### 12. Amendment (2026-12-31): a manifest asks for no more than its bundle declares

§11 holds each container that cloister writes. A manifest that an operator wrote
said for itself which of root's rights its containers keep, and what its pods
ask of their node. `cluster k8s` read of that the node's network and ports
alone, and copied the rest as it was. So a bundle could have on Kubernetes what
`cluster.toml` does not say it needs, and lose it where it is placed next. It
now reads all of it. It refuses a manifest that asks for more than its bundle
declares, and copies any other unchanged, as before.

**A container keeps what its bundle declares, and its manifest says so.** kind
0.33.0 gives a container whose manifest says nothing fourteen of root's rights,
a way to gain others, and no filter on its system calls. So each container of a
bundle placed `kubernetes` or `knative`, an init container too, says three
things in its `securityContext`, as one that `cluster lower` writes does:

- it drops every right that its bundle does not declare, and adds none of them
  (`capabilities`);
- it can gain none (`allowPrivilegeEscalation: false`);
- its system calls are filtered, by its runtime's own profile or by one that its
  node keeps (`seccompProfile`, which its pod may say for it).

What a bundle declares is the most that each of its containers may keep, and one
may keep less. A container may be root in name (`runAsUser: 0`). The right to
listen below 1024 is for a bundle that answers a declared port there, in its
pods: the number its Service is dialled at gives it nothing.

**A pod is a guest of its node.** The node is the platform's, and every bundle
is a guest there
([ADR-0080](0080-the-host-runs-the-platform-every-bundle-is-a-guest.md)). No
field asks for what is a node's (§11), so a manifest does not either. One is
refused whose pods ask for:

| What | By |
|---|---|
| their node's network, processes or shared memory | `hostNetwork`, `hostPID`, `hostIPC`, and a Windows pod's `hostProcess` |
| a directory of their node's | a `hostPath` volume, or a PersistentVolume in the manifest that names one (`hostPath`, `local`) *(since the same date none is in a manifest: §15)* |
| a share or a disk that their node mounts for them *(added the same day)* | a volume of a kind that the level `restricted` admits for no pod, such as `nfs` |
| every right of root's over their node | `privileged` |
| less to hold them there | a seccomp or AppArmor profile that is `Unconfined`, an unmasked `/proc` (`procMount`), an SELinux user or role of their own, and an SELinux type or a kernel setting (`sysctls`) that the level below admits for no pod |
| a call that their node makes | a `host` in a probe or a lifecycle hook, which no policy on the bundle's calls holds (§10) |
| a place that the cluster keeps for its own pods *(added 2027-01-01)* | the `priorityClassName` `system-cluster-critical` or `system-node-critical` |

A port opened on the node (`hostPort`) is refused as before, unless
`cluster.toml` declares who reaches it from outside
([ADR-0070](0070-placements-and-channel-strength.md) §3).

Each has another way:

- A pod claims its node's directory, a share or a disk
  (`persistentVolumeClaim`), from a PersistentVolume that whoever runs the
  cluster applies, and that names the claim (§15). Knative takes a claim where
  whoever runs the cluster enables it
  (`kubernetes.podspec-persistent-volume-claim`, in its ConfigMap
  `config-features`).
- A probe that names no `host` asks the pod itself, and its `httpHeaders` may
  name a `Host`.
- What runs a node, such as a network plugin or a storage driver, is no bundle.
  It is applied apart from these manifests, and a bundle that calls it names its
  Service ([ADR-0069](0069-declared-connections.md) §1).
- A program that asks something else of a kernel belongs in a microVM (§11).

*Added the same day:* **a pod's volume is its namespace's, a claim or an
image.** A pod's node gets each of its volumes, and by most kinds of them the
manifest names what it gets, such as a share on another machine. No policy on
what the bundle calls holds a node. On kind 0.33.0 a pod whose policy admits
port 53 alone got no answer from a machine outside the cluster, and read a file
from a share there by its volume. The mount of another pod got through to a
bundle whose policy admits nobody. A PersistentVolume names the same things, and
it is the whole cluster's (§15). So of the thirty kinds of volume that
Kubernetes 1.37.0 has, `cluster k8s` takes the nine that its level `restricted`
admits by that release, and no other:

- what the pod's namespace holds (`configMap`, `secret`, `downwardAPI`,
  `projected`);
- a directory of the pod's own (`emptyDir`);
- a claim (`persistentVolumeClaim`, `ephemeral`);
- an image (`image`). Its files may be programs, and each new pod gets what its
  tag names then, so `--locked` holds it to a digest, as a container's
  ([ADR-0083](0083-every-placement-runs-images-by-digest-resolved-for-you.md)
  §5);
- what a driver of the cluster's serves (`csi`). A driver serves a pod's own
  volume only where whoever runs the cluster has it say so
  (`volumeLifecycleModes`, in its CSIDriver). What the manifest says to it
  (`volumeAttributes`) is in words of the driver's own, and they may name a
  server: told to serve such volumes, csi-driver-nfs 4.9.0 mounted the share
  above by them. `cluster k8s` does not read those words. It prints an `unknown`
  note where there are any, which `--fail-on unknown` refuses.

**The cluster holds the pods that no manifest shows.** A bundle's pods may come
from something else than its manifest: a controller makes them, from an object
of a kind cloister does not know, or the bundle's own program does, through the
cluster's API. So the Namespace that `cluster k8s` writes for a bundle placed
`kubernetes` has the API server refuse each pod there that asks for what is its
node's, by a level of Kubernetes' own, `baseline`
(`pod-security.kubernetes.io/enforce`).

The level's rules change as Kubernetes does. The API server of kind 0.33.0,
which is release 1.37.0, keeps those of the releases before it. Asked for each
since 1.24, it refuses a probe's `host` since 1.34, and takes one SELinux type
more since 1.31. So the Namespace names the release whose rules cloister reads
(`enforce-version: v1.37`), and a later server is asked for those. A server that
does not know the release goes by the newest it has (tried with `v1.99` on
1.37.0).

What that level refuses, `cluster k8s` refuses first, by name, of each pod it
reads. It has to: the API server takes a Deployment whose pods the level
refuses, with a warning, and then makes none of them, which only events say. The
level says nothing of what a container keeps where its manifest says nothing. It
takes each kind of volume but a `hostPath`. So there `cluster k8s` alone asks.

*Added 2027-01-01:* **a pod takes no place that the cluster keeps for its own.**
Every cluster has two classes of priority, `system-cluster-critical` and
`system-node-critical`, and takes a pod of either in any namespace. On a node of
kind 0.33.0 that had no room for both, such a pod had the pod of another bundle
put off it. The kernel of a node also spares a pod of the second as it does one
with guaranteed limits, though the pod declares none (`oom_score_adj` −997). So
a manifest whose pods name either is refused. Where a bundle's pods are to go
before others', they name a PriorityClass that whoever runs the cluster applies
(§15). Kubernetes lets nobody else make a class whose name begins with
`system-`, or one above 1000000000, so the cluster's own pods still go first.

The level says nothing of a pod's priority. So the directory of a bundle placed
`kubernetes` has a ResourceQuota too, of no pod of either class. The API server
then refuses one there, whoever makes it, and names the quota. It counts no
other pod, and a quota of the operator's own holds beside it (tried on releases
1.32.2, 1.34.0 and 1.37.0). No bundle's program may change one (§15). A pod that
ran before the quota was applied runs on. A Knative bundle's namespace may hold
what is no bundle's, so no quota is written there. Knative 1.24.0 as released
refuses a `priorityClassName` of any name.

Three Namespaces do not ask for the level, and `cluster k8s` says so of the
first two:

- **One that the bundle's manifest declares** is its operator's, and is copied
  as it is. One with no level is an `unknown` note, which `--fail-on unknown`
  refuses. One at `privileged` says that it is meant.
- **That of a bundle whose pod opens a port on its node**, as `cluster.toml`
  declares. The level refuses every such port, so this is an `unknown` note too,
  until the manifest declares the Namespace at `privileged`.
- **A Knative bundle's** may hold what is no bundle's (ADR-0070 §4), which the
  level would hold as well.

A mesh that adds a container to each pod may have it change the pod's network,
which takes a right the level refuses. The bundle's operator then declares the
Namespace in its manifest, at `privileged`.

**What is not held yet:**

- a pod that no manifest shows: which of its runtime's rights it keeps, what its
  node mounts for it, and in a Knative bundle's namespace, what else it asks for
  of its node, and its priority. An admission policy that `cluster k8s` writes
  for each bundle's pods would hold each. *Amended 2026-12-31:* a Knative
  bundle's own program is given no right to make one there (§15);
- what a driver of the cluster's gets for a pod's own volume (`csi`), which is
  said and not held. *Amended the same day:* a volume that a node mounts over a
  network (`nfs`, for one) was not held either, and a manifest's is refused now;
- a device that a manifest asks for by a resource's name, which whoever runs the
  cluster has put there;
- what a pod may do through the cluster's API, by its service account. *Amended
  2026-12-31:* a pod holds a token for that API only where its bundle declares
  that it calls it (§14), and what a manifest lets its program do there is held
  to its bundle (§15);
- a cluster whose API server is older than 1.37, which goes by its own rules;
- what a plan says of any of this, which `inspect` does not compare.

Prior art: the levels are
[Kubernetes' own](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/podsecurityadmission),
as GKE documents them: `baseline` is "minimally restrictive", and `restricted`
"follows Pod hardening best practices". GKE Autopilot blocks a node's
namespaces, its ports and a privileged container by default, and lets a pod read
a node's directory only beneath `/var/log`. It takes the kinds of volume that
`restricted` admits, and `gcePersistentDisk` and `nfs`
([its security page](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/autopilot-security)).
A PriorityClass that whoever runs the cluster applies is how GKE has some
workloads go before others
([its page on spare capacity](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/capacity-provisioning);
each read on 2026-12-31).

Rejected:

- **The level `restricted`.** It has each container say that it does not run as
  root. kubelet starts none that says so where its image names its user by a
  word (tried on kind 0.33.0 with memcached's), as mache's image does, and a
  bundle that needs root could not run.
- **The level alone, with no manifest read.** A bundle whose pods it refuses is
  applied and does not run, and it takes a container that keeps every right its
  runtime gives.
- **Write the three lines into the manifest.** It is its operator's, and copied
  unchanged (ADR-0070 §2).
- **A note in place of a refusal.** A need nobody declared would be met on one
  placement alone.
- **A field that gives a bundle its node.** Every bundle is a guest (ADR-0080).
- **The newest release's rules** (`latest`). Once a cluster is upgraded, it
  could stop taking what `cluster k8s` takes.
- **Take `nfs`, as Autopilot does** *(added the same day)*. Autopilot keeps a
  pod from its node. A bundle is also kept to what it declares that it reaches.
- **Take a share where the bundle declares `outside`** *(added the same day)*.
  Its node's call gets past the policies of the other bundles too, and the same
  share in a PersistentVolume is for whoever runs the cluster to apply.
- **Refuse `csi` too** *(added the same day)*. Whoever runs the cluster has the
  driver serve every pod there, and what it gets is not known to be outside what
  the bundle declares. So it is said.
- **Refuse every class of priority** *(added 2027-01-01)*. Which pods go first
  is for whoever runs the cluster to say, and they say it by the classes they
  apply.
- **A field for a bundle's priority** *(added 2027-01-01)*. It is a place among
  the other pods of one cluster, and no other placement has one to give.
- **Wait for the admission policy above** *(added 2027-01-01)*. A quota holds
  this in the bundle's own namespace, on every release tried.

Held by `cli/test/cluster/k8s-privileges.test.mjs`: what each container has to
say, by what its bundle declares, that `cluster lower` says it, and that each
pod the level refuses is refused, each of the cluster's own priorities, and each
kind of volume but those nine. It holds the quota whole too. The pods, and what
the API server of kind 0.33.0 answered of each, are in
`cli/test/fixtures/pod-levels.mjs`. `cli/test/cluster/locked.test.mjs` holds an
image that is a volume. CI's lowered-kind job asks the API server it runs about
each of them again, in a namespace that `cluster k8s` wrote, and which classes
of priority it has for its own (`dev/pod-levels.mjs`).

### 13. Amendment (2026-12-31): an internal network leaves the engine's host out

A container on internal networks alone could still call one machine that is not
in its cluster: its engine's host, at the host's own address on such a network,
where the engine runs as root (§10). What the host serves on every address
answered there, and no connection names it.

The compose file now asks, of each internal network, that the engine's host has
no IPv4 address on it, and that it has no IPv6:

```yaml
    internal: true
    enable_ipv6: false
    driver_opts:
      com.docker.network.bridge.inhibit_ipv4: "true"
```

| Engine | What it does with the two | What a container there reaches of the engine's host |
|---|---|---|
| Docker run as root, each major release from 20.10 to 29 | gives its host no IPv4 address on the network, and a container no IPv6 one | nothing, at any address the host has |
| podman run as root, 4.9.3 and 5.7.0 | takes them, and leaves the option out of the network's record | what the host serves on every address, at the host's addresses on the network, as before |
| podman run without root, 4.9.3 and 5.7.0 | the same | nothing, as before |

Each was tried on 2026-12-31. A container finds its peers by name as before, and
a published port is on another network, which asks for nothing new.

The file says no to IPv6 because an operator may have Docker give it to each
network (`com.docker.network.enable_ipv6`, among its `default-network-opts`).
There, with the option alone, the host had IPv6 addresses on an internal network
and answered at them (Docker 28.5.2 and 29.10.2). The kernel gives the host a
link-local one on each network all the same, which a container with no IPv6
address does not reach.

**What the file asks of a network goes with the first word of its name.** An
internal network is `inside.<A>.<B>` between two bundles, and `inside.<A>` for a
bundle that no connection joins to another. Each had another name, because
compose finds a network by its name, and no release that was tried carries what
runs on a network over to new settings (on 2026-12-30 and 2026-12-31, on Docker
and on podman):

| Compose | A network whose settings have changed, with containers on it |
|---|---|
| 2.20.3, 2.27.3, 2.30.3 | stays as it was. Compose says nothing, and ends with 0 |
| 2.33.1 | is not made again. Compose ends with 1, and leaves the containers stopped |
| 2.38.2, 2.39.4, 5.1.3 | is made again. The same containers are started on it without their service's name, so no peer finds them, after another `up` too. Compose ends with 0 |

So settings that change get a word of their own, and a test holds each word to
its settings. Compose then makes a new network, and each container of the old one
anew. `cluster up` removes the old networks first
([ADR-0071](0071-who-owns-a-running-workload.md)): it moved a running cluster of
sixteen bundles to these by each of six releases of Compose, on Docker and on
podman (2.20.3 to 5.1.3). Compose run alone leaves the old ones, and Docker had no
addresses for both: compose ended with an error, and the run went on as it was.

**What is not held yet:** the engine's host, where podman runs as root. Podman
run without root refuses it.

Rejected:

- **The option `gateway_mode_ipv4=isolated`** (§10). Docker 28 leaves its host no
  address by it too, but podman 5.7.0 and Docker 27.5.1 refuse a network that
  asks for it, and Docker 23 to 26 take it and do nothing. One compose file is
  for every engine.
- **Have `cluster up` compare each network with the file, and make anew what
  differs.** Podman's record of a network lacks the option, so every `up` would
  find a difference. And compose run alone would do as the table says.
- **A digest of its settings in each network's name.** It says nothing to whoever
  reads the file, the graph or the engine's list.

Held by `cli/test/cluster/outside.test.mjs`: what the file asks of a network, by
the first word of its name, in every cluster of this repository's. In CI's
compose-hold job each container that is kept in its cluster asks for what the
engine's host serves, at each IPv4 address that host has, on Docker run as root
and on podman run without it, and is to have no IPv6 address but the link-local
one podman gives each container (`dev/compose-hold.mjs`).

### 14. Amendment (2026-12-31): a pod holds a token for its cluster's API server only where its bundle calls that server

Kubernetes gives each pod a token of its service account, in a file, unless its
manifest says not to. With it the pod's program is known to its cluster's API
server, and may do there what that account may. Nothing in `cluster.toml` said
which bundle needs one, and neither compose nor a microVM gives a bundle any. So
a bundle had on Kubernetes what it had not declared, which §12 left open.

**The declaration is the connection.** A bundle that calls that server declares
it as it does any Service that cloister does not place
([ADR-0069](0069-declared-connections.md) §1):

```toml
[[connections]]
from = "dashboard"
name = "cluster-api"
appProtocol = "art.http"

[[connections.targets]]
env = "prod"
kubernetesService = { name = "kubernetes", namespace = "default", port = 443 }
```

It declares `outside = "any"` too, since that server's address is no pod's
([ADR-0070](0070-placements-and-channel-strength.md) §4). In an environment
where a connection of the bundle's has such a target its pods hold a token, and
no other bundle's do. A Worker's calls are its host's to make
([ADR-0089](0089-workerd-is-a-runtime-inside-a-placed-bundle.md)), so the host's
pods hold the token for a connection that a Worker declares.

**Every other pod says that it holds none.** `cluster lower` writes
`automountServiceAccountToken: false` in the spec of each pod whose bundle
declares no such connection, and `cluster k8s` holds an operator's manifest to
the same. For a bundle that declares one, `cluster lower` writes `true`. In a
Knative Service it writes nothing there, since Knative v1.24.0 takes `false` and
refuses `true`, and Kubernetes gives the pods their token unasked. A manifest
gives a pod a token in three ways (each tried on kind 0.33.0, which is release
1.37.0):

| In the manifest | What the pod's containers hold |
|---|---|
| a pod that says nothing, or `true` | its account's token |
| a volume that asks for a token (`serviceAccountToken`) | that token, whatever the pod says |
| a Secret of type `kubernetes.io/service-account-token` | the token that the cluster writes into the Secret, where a container reads it |

A pod that says `false`, and has neither of the others, holds none. Where the
bundle declares no such connection, `cluster k8s` refuses each of the three by
name, and says what to write.

A service account may opt out for its pods. `cluster k8s` does not go by that. A
pod that says `true` is given the token all the same, and an account changed to
say `false` took it from no pod that ran. A pod whose own manifest comes to say
`false` is made anew by its Deployment, without one.

**A token is for somebody.** A volume may ask for one for an audience of its
own, such as a store of secrets. The API server answers such a one 401, so it is
not refused. A token is for that server where the volume names no audience, or
names the server as its cluster does (`kubernetes.default.svc`).

**What the token lets a program do is what its account may.** Each bundle placed
`kubernetes` has a namespace of its own, so the account its pods run as by
default is its own too. With nothing bound to that account, the API server told
a pod what it says of itself (`/api` and `/apis`: 200 with the token, 403 with
none) and refused it the cluster's namespaces, pods and Secrets. More is for a
Role that the bundle's operator binds to the account, in a file that the
placement row lists (`extraManifests`). A bundle that declares `outside = "any"`
and no such connection reaches that server as it does any host, and is nobody
there.

**A token is what shows that the connection is used.** A program finds that
server by variables that Kubernetes gives every container
(`KUBERNETES_SERVICE_HOST`), so no address in the manifest need name it. A
manifest that gives a pod a token for it, in any of the three ways, evidences
the connection. So does one from before this amendment, which says nothing of
tokens. Where each pod says `false`, and nothing brings another, the connection
is an `unknown` note, which says what to take out and which `--fail-on unknown`
refuses (ADR-0070 §2).

**What is not held yet:**

- what the account may do at that server: the Roles and bindings that a manifest
  holds are copied as they are. *Amended 2026-12-31:* they are read, and give the
  program no right by which it could undo what holds it, or reach past its
  bundle (§15);
- a pod that no manifest shows, which holds its account's token unless what
  makes it says otherwise. The admission policy that §12 names would hold it
  too;
- a token for that server by another name. Each API server is told which
  audience it goes by, and kind's goes by
  `https://kubernetes.default.svc.cluster.local` alone;
- a certificate that a volume asks for in the pod's name (`podCertificate`).
  kind 0.33.0 issued none for three signers tried, so whether that server knows
  a pod by one was not seen;
- a credential for that server that an operator keeps in a Secret or ConfigMap
  of their own, which is not told from any other value there;
- what a plan says of any of this, which `inspect` does not compare.

Prior art: GKE's guide asks the same of a pod that does not call the API server
("set automountServiceAccountToken=false in the Pod specification"), and gives
each workload an account of its own, with a least-privilege role ([best
practices for GKE
RBAC](https://docs.cloud.google.com/kubernetes-engine/docs/best-practices/rbac),
read on 2026-12-31). Of 86 workloads in 31 published manifests read that day, 75
left it to the default, and 27 held the token of an account that their file
binds to no role.

Rejected:

- **A field for it.** The connection says it already, and a token that no
  connection uses would be a grant (§9).
- **Have a pod that holds a token say so, by `true`.** Knative refuses a Service
  that does, so each kind would have had a rule of its own.
- **Go by the account.** Above. None of those 86 workloads relies on its account
  to say `false`.
- **Write the line into the manifest.** It is its operator's, and copied
  unchanged (ADR-0070 §2).
- **Write the namespace's `default` account, with the line.** The cluster makes
  that account by itself as soon as the namespace is there. A directory that
  held both failed to apply 37 times of 40.
- **A note in place of a refusal.** A need nobody declared would be met on one
  placement alone.

Held by `cli/test/cluster/manifest-tokens.test.mjs`. CI's lowered-kind and
lowered-knative jobs ask each program of their bundles that keeps running
whether its pod holds a token. Each cluster has one bundle that declares the
connection, and the API server knows it by its token. In the first, once that
bundle declares the connection no more, its new pod holds none.

### 15. Amendment (2026-12-31): a manifest keeps to its bundle's namespace, and lets no program undo what holds it there

§12 and §14 hold the pods of a manifest, and ADR-0070 its Services and
NetworkPolicies. It may hold other objects too, and `cluster k8s` copied those
as they were. Some are the whole cluster's, such as a role over every namespace.
Others are the bundle's own, and give its program rights at the cluster's API
server, in the namespace where what holds the bundle is kept: the Namespace, by
whose level the cluster refuses a pod (§12), and the NetworkPolicies that say
who calls whom ([ADR-0070](0070-placements-and-channel-strength.md) §4).
`cluster k8s` now reads both.

**A manifest holds what is in its bundle's namespace.** An object's kind says
whether it is, since the API server takes one of a kind that is in none whatever
namespace it states. `cluster k8s` refuses each of those by name, in a
kubernetes bundle's manifest and in a Knative one's, but for the bundle's own
Namespace. A Knative bundle's is the one that its Service states. The kinds are
Kubernetes' own: 39 of them, as the API server of kind 0.33.0, which is release
1.37.0, lists them with all of its APIs turned on
(`cli/lib/cluster/manifest-scope.mjs`). *Amended the same day:* and the one that
Knative Serving 1.24.0 adds, a ClusterDomainClaim, which gives a namespace a
name outside the cluster.

Whoever runs the cluster applies such an object, before these manifests and
apart from them. What a bundle wants of one has a way of its own in a manifest:

- A pod takes a PersistentVolume by a claim. The volume names that claim
  (`claimRef`), or the first claim that fits takes it, another bundle's too.
- What a program may do at the API server is for a Role and a RoleBinding,
  below.
- What answers for the whole cluster, such as a controller with kinds of its
  own, is no bundle. All of it is applied apart, and a bundle that calls it
  names its Service ([ADR-0069](0069-declared-connections.md) §1).

**A manifest lists no address for a Service.** The addresses of the cluster's
network are no namespace's either. A Service that listed another namespace's pod
in `externalIPs` answered the calls made to that pod. One for which an
EndpointSlice listed such a pod sent it part of its own. The cluster gives a
Service of type `LoadBalancer` its address and one of type `NodePort` a port of
each node, and lists by itself the pods that answer for it. So a manifest says
none of that, whoever is declared to call the Service. Nor does it hold a
CSIStorageCapacity, which says what room a storage driver has: the scheduler
goes by it for every bundle's pod.

**What a program may do leaves what holds it as it is.** Its operator says what
it may do by a Role, and by a RoleBinding of that Role to the bundle's account.
A Role that a program is bound to is refused where it lets the program do any of
these. Each was tried, on kind 0.33.0 or on the release named.

| What | By | What came of it |
|---|---|---|
| change its Namespace | `update`, `patch` or `delete` of it, or a write of its `status` or `finalize` | A program that was refused a pod in its node's process namespace set its Namespace's level to `privileged`, and was given one. On release 1.32.2 a Namespace that is deleted loses its policies before its pods have ended |
| change the NetworkPolicies there | a new one, or a change or removal of one | Policies add up, so one more admits what the others don't. With none left, nothing is refused |
| change the ResourceQuotas and LimitRanges there | a new ResourceQuota, or a change or removal of either | A program lifted a quota of one pod, and a limit of 64 MiB a container. A new LimitRange only holds more. A cluster may admit a pod of some priority only where a quota says so, and a new quota had it admit one |
| change the address its pods are known by | a write of a pod's `status` | The cluster's network knows a pod by the address that its status states. While that was another, until its node put the right one back, a pod that nobody may call was called, and one that may call nobody called another namespace's |
| take an address that is not its bundle's | a new or changed Service, or a write of its `status` | As above. A Service answers at an address that its status states, too |
| send its callers to an address that is not its bundle's | a new or changed EndpointSlice or Endpoints | As above, and a host outside the cluster was sent part of the calls as well, where the caller may call one. A Knative bundle's calls all went where its revision's Endpoints said |
| publish its bundle outside the cluster, for a Knative bundle | a new or changed Knative Service, Route or DomainMapping. *Amended the same day:* or whatever else leads callers there from outside, such as an Ingress or a Service (ADR-0070 §2) | A port's `expose` says whether a Knative bundle answers outside, and its Service's label holds that (ADR-0070 §2). A program took the label off, and its bundle answered there. It did so by a Route that the program wrote too, and by a DomainMapping, where the cluster lets one claim its name |
| *Added the same day:* have Knative run pods there, for a `kubernetes` bundle | a new or changed Knative Service, Configuration or Revision | A Knative Service in the namespace of such a bundle was answered from outside the cluster, though the policies there admit nobody (ADR-0070 §2) |
| *Added the same day:* run pods there that are not held as its bundle's are, for a Knative bundle | a new or changed object of a kind that runs pods: a Pod, a Job or a Deployment, for three, or a Knative Service, Configuration or Revision | Such a bundle's namespace may hold what is no bundle's (ADR-0070 §4), so nothing there holds a pod that is not its Service's. The Namespace asks for no level (§12): a privileged pod that a program made there ran in its node's process namespace, and saw 196 devices where its Service's own saw 16. The policy written for the bundle goes by the label that Knative gives its Service's pods. It held no pod that a program made there, by any of ten kinds, nor its Service's own once the program had taken the label off |
| *Added the same day:* add a container there that asks for what is its node's, for a Knative bundle | a write of a pod's `ephemeralcontainers` | A program added one to its Service's pod, and that container saw 196 devices, where the program's own saw 16. In a namespace that asks for the level `baseline` the API server refused it |
| *Added 2027-01-01:* change what the gateway serves, for the bundle that runs it | a change or removal of a ConfigMap | A new pod of the gateway's served what the ConfigMap held as the pod started, whatever the digest beside it said ([ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md) §4) |
| say what room the cluster's storage has | a new or changed CSIStorageCapacity | The scheduler goes by one in any namespace. It chose a node for another bundle's pod on the word of one |
| take a device that another bundle holds | a write of a ResourceClaim's `status` | On release 1.34.0 a claim whose status named the device of another's was given it. Release 1.37.0 asks for a right that no Role gives |
| take rights that it was not given | `escalate` on a Role, `bind` on one or on a ClusterRole | The API server lets an account give no more than it has, but for these two |

A `*` gives each of these, so a rule names what its program needs. A name
spelled in another way gives nothing, and is not refused.

*Added the same day:* a program that is to run pods, such as Jobs, has its
bundle placed `kubernetes`. The policies there select every pod of the
namespace, and the Namespace asks for the level, so what the program runs is
held as what the manifest runs is. A Job that such a program started answered no
pod of another namespace, and the API server refused the program a privileged
pod. A Knative bundle runs its Knative Service alone, by its manifest (ADR-0070
§4) and by its program.

The rule goes by the right, whatever the bundle's `outside` says. A bundle whose
program calls that server says `"any"` (§14), so no policy of cloister's holds
what its pods call. What they ask of their node is held all the same (§12), and
such a right would undo that.

**A manifest gives rights to its bundle's own programs.** A RoleBinding is
refused that takes in another bundle's account, or everybody's, such as
`system:authenticated`. So is one that binds a program to a role whose rules the
manifest does not hold: a ClusterRole, or a Role that somebody applies apart.
The cluster's own `edit`, for one, may change its namespace's policies. And a
program is given no rights in a namespace that it shares with another bundle, as
a Knative one may, since a Role is over everything there. People, and groups of
them, may be given what their operator says.

Rights beyond all of this are for whoever runs the cluster to give, apart from
these manifests.

**What is not held yet:**

- what §12 and §14 leave open of a pod that no manifest shows, which a program
  makes by its rights too. *Amended the same day:* a `kubernetes` bundle's does,
  and a Knative one's has no right to;
- another way in to a Knative bundle that its manifest holds beside its Service,
  such as a Route, whatever its port's `expose` says (ADR-0070 §2). *Amended the
  same day:* each is held to the port now;
- the name of a host that an Ingress or a DomainMapping states, which another
  bundle's may state too, in a manifest or as a program writes one;
- a kind that is neither Kubernetes' own nor Knative's. Its
  CustomResourceDefinition says whether it is in a namespace, and no bundle's
  manifest holds one. Nor is a rule read that names a network plugin's own
  policies (ADR-0070 §4);
- rights that somebody gives a bundle's account apart from these manifests;
- a kind that a later release adds, until the list has it. CI asks the API
  server it runs;
- what a plan says of any of this, which `inspect` does not compare.

Prior art: the cluster's own role `admin` writes none of what the table names in
Kubernetes' own API groups but a NetworkPolicy and a Service, and may neither
`escalate` nor `bind` (release 1.37.0). *Amended the same day:* it writes what
runs pods as well, which the table names for a Knative bundle, and adds no
container to a pod that runs. Config Sync keeps the two scopes apart
as well. Of a root source of truth, which holds "cluster-scoped and
namespace-scoped configs", it says that a "central administrator typically
governs" it. A namespace's own holds "namespace-scoped configs", and may be left
to "non-administrative users" ([configuring more than one source of
truth](https://docs.cloud.google.com/kubernetes-engine/config-sync/docs/how-to/multiple-repositories)).
GKE's guide asks for "a Role with a RoleBinding" where the resources are in one
namespace, and that no account is bound to a role with `escalate` or `bind`, nor
any role to `system:authenticated`. It also says: "Unless necessary, don't give
Pods permission to self-modify" ([best practices for GKE
RBAC](https://docs.cloud.google.com/kubernetes-engine/docs/best-practices/rbac)).
GKE refuses a Service that lists `externalIPs`, by default in clusters created
since 1.21 ([hardening your cluster's
security](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/hardening-your-cluster);
each read on 2026-12-31), and release 1.37.0 warns that the field is deprecated.
Of 36 published manifests read that day 31 have workloads, and 25 of those hold
something of the whole cluster's beside a Namespace. Of the 36 Roles in all of
them one gives a right refused here: every verb on Services and Endpoints.

Rejected:

- **Go by the namespace an object states.** The API server does not.
- **Take the kinds that only name a choice**, such as a PriorityClass or a
  StorageClass. Its name is the cluster's, so where two bundles bring one of the
  same name, the last applied is both's.
- **A field, or a directory of its own, for what a bundle wants of the whole
  cluster.** Every bundle is a guest
  ([ADR-0080](0080-the-host-runs-the-platform-every-bundle-is-a-guest.md)), and
  what is there for all of them is the platform's.
- **Ask the cluster which kinds are in no namespace.** `cluster k8s` runs with
  none at hand, and what it refuses is to be the same everywhere.
- **Say in `cluster.toml` which rights a program has.** A Role says it in the
  API's own words, and a field would be a grant (§9).
- **Let a program have what the cluster's own `admin` has.** That role changes
  the policies there, and lacks much that undoes nothing, such as writes of a
  Deployment's `status`.
- **Take a binding to the cluster's own `view`,** which only reads. Its rules
  are the cluster's to change.
- **Refuse any write of a Role or a binding,** as GKE's guide asks. It gives a
  program nothing that it has not (above).
- **Take a write of a Service, and leave its addresses to the cluster.** Some
  clusters refuse a Service that lists any, and kind does not.
- **Hold every pod in a Knative bundle's namespace**, by a policy that selects
  them all and a level on the Namespace. Both would hold what is no bundle's
  there (ADR-0070 §4).

Held by `cli/test/cluster/manifest-scope.test.mjs` and
`cli/test/cluster/manifest-rights.test.mjs`. CI's lowered-kind job asks the API
server it runs which kinds are in no namespace (`dev/cluster-kinds.mjs`), and
its lowered-knative job asks one that has Knative. The first also has a program
that may write Roles and bindings there ask to change its Namespace, the
policies and quotas there and its pod's address, to write a Service and an
EndpointSlice, and to give itself more. It is refused each.

## Consequences

- mache declares `workspace = "write"` and `--path /work`, and its listener
  is a `[[bundles.ports]]` entry. Its compose service mounts the workspace,
  which it never had. Its microVM plan is refused by name, naming the
  workspace, instead of launching without one.
- What a microVM placement must still be built to provide, for nothing to be
  lost:
  1. the workspace (cloister-dc4a53, by cloister issuing RunSpec and RunGrant);
  2. a service with no wall-clock ceiling (ley-line-open-e6b1bb);
  3. state that survives a run (ley-line-open#600), declared as `state` (§4);
     a launch plan refuses a bundle that declares it until the pin has
     `guestState`;
  4. outbound access, through the broker (ley-line-open-e2c5ce);
  5. the gateway reaching a microVM bundle, by a host-side join or with the
     gateway itself in a microVM;
  6. a guest per tenant, for a `perTenant` bundle (§6).
- The remaining `process` exemptions are read against this list, not
  re-justified.

## Alternatives considered

- **Exempt the bundle.** Rejected on the owner's direction. An exemption
  records the gap and closes nothing.
- **Keep `fs.allow`, and teach the microVM tier to carry it.** ley-line-open
  never folds a host path into a guest: that would widen what LLO grants
  itself. The guest's files come from its rootfs or from a workspace share.
- **Declare the need per placement.** The need is the bundle's; the mechanism
  is the placement's. Per-placement declarations are how a need gets written
  for one tier and lost in the next.
