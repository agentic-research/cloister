---
title: "ADR-0089: workerd is a runtime inside a placed bundle, not a placement"
status: Accepted (2026-12-05)
date: 2026-12-05
tags: [cluster-toml, placements, workerd, workers, strength, tenancy, drivers]
tracking-bead: cloister-ca2582
relates_to:
  - 0013-slice-grant-enforcement.md
  - 0030-multi-workerd-tenant-isolation.md
  - 0038-derive-bundle-image-from-packages.md
  - 0070-placements-and-channel-strength.md
  - 0075-one-graph.md
  - 0080-the-host-runs-the-platform-every-bundle-is-a-guest.md
  - 0081-cloister-is-a-core-drivers-and-features.md
  - 0088-a-bundles-cpu-and-memory-are-declared-once-and-applied-exactly.md
  - 0090-the-gateway-runs-what-its-cluster-directory-declares.md
---

# ADR-0089: workerd is a runtime inside a placed bundle, not a placement

## Status

Accepted (2026-12-05). The owner asked: "Are we correct keeping workerd on
same hierarchy as rest? It feels like maybe not." It is not, and this says
where it belongs.

It amends [ADR-0070](0070-placements-and-channel-strength.md) §2 to §4,
[ADR-0075](0075-one-graph.md) §4 and §14,
[ADR-0081](0081-cloister-is-a-core-drivers-and-features.md) §1 and
[ADR-0030](0030-multi-workerd-tenant-isolation.md) §A5. §5's amendment of
2026-12-08 amends [ADR-0038](0038-derive-bundle-image-from-packages.md)'s link
from a bundle to its inputs. The table at the end says what is built.

## Context

A placement answers one question: where does this bundle's process run in
this environment? `microvm`, `compose`, `kubernetes`, `knative` and
`cloudRun` each answer it. ADR-0070 §2 lists `workerd` beside them, and
`workerd` does not answer it. workerd is a program that a process runs. The
gateway is an image whose command is `workerd serve`, and that image is
placed like any other: it is a compose service today, and a microVM guest
once [ADR-0080](0080-the-host-runs-the-platform-every-bundle-is-a-guest.md)'s
work is done.

So there are two levels, and the schema has one:

```
environment
  placement        where a process runs: microvm, compose, kubernetes, ...
    process        a bundle's image, running
      Worker       a V8 isolate, when the process is workerd
```

The tree shows the cost of writing the lower level as if it were the upper.

- **The placement kind is used by nothing.** `kind = "workerd"` parses, and
  every emitter refuses it by name. No `cluster.toml` in this repository
  has one. What runs is `cloister-router`, an ordinary image, placed
  `compose`.
- **"Runs inside the gateway's workerd" is written four ways, and none of
  them names the workerd.**
  - The placement kind `workerd` says a bundle runs in workerd, and not
    whose.
  - The bundle kind `workerd` says "a v8 isolate inside the router's
    workerd". The router is assumed.
  - `workerdServiceName` gives a bundle's name in a workerd config. Code
    reads its presence as "inside the gateway's workerd".
  - An input's `tenancy.workerdId` does name something, a bundle. Nothing
    requires that bundle to run workerd.
- **One of them is read wrongly.** `worker-connections.mjs` binds a
  connection inside the process, with no address, when its target names a
  Worker. A test declares exactly that for a bundle with an image of its
  own. Compose then starts that bundle's container, and gives the gateway
  no address for it: the bundle runs twice in the declaration, and the copy
  that was started is reached by nothing. With two workerd processes in one
  cluster, which is ADR-0030's shape, the same reading binds a connection
  that crosses processes as if it did not.
- **Its strength disagrees with itself.** ADR-0070 §3 says a `workerd`
  placement delivers `capability`. `strengthOf("workerd")` returns `none`,
  and ADR-0075 §4 keeps it there. Neither is right alone. Two Workers in
  one process reach each other only through a binding, so that edge can be
  `capability`. A Worker reaching anything outside the process is dialled by
  the process, so that edge is as strong as the process's placement makes
  it. A flat list of placements cannot say "inside".
- **The same holds for what ADR-0070 §3 and
  [ADR-0088](0088-a-bundles-cpu-and-memory-are-declared-once-and-applied-exactly.md)
  attach to a placement.** The isolation boundary table has a `workerd` row
  beside `microvm` and `compose`, though a Worker's isolate sits inside one
  of them. CPU and memory limits bound a process, and a Worker is not one.

### Prior art

- **workerd's own config.** `workerd.capnp` (1.20260511.1, the version this
  repository pins) describes `Config` as the "top-level configuration for a
  workerd instance": a list of services and a list of sockets. Of the
  services it says: "These names are private; they are only used to refer
  to the services from elsewhere in this config file", and "Services are
  not reachable until you configure some way to make them reachable, such
  as via a Socket." Nothing in it says where the instance runs. A Worker's
  name means something only inside one instance.
- **Kubernetes** separates where a Pod is scheduled from what runs its
  containers. Scheduling picks a node. The runtime is chosen by
  `RuntimeClass`, behind CRI. A container has no node of its own: it runs
  where its Pod runs.
- **ADR-0030 D1** already states the two layers for tenants: "Outer:
  process-per-tenant. Kernel-enforced. Inner: isolate-per-bundle within a
  tenant's workerd. V8-enforced."
- **ADR-0080** already states that they stack: workerd "starts no microVMs,
  so it can run inside one: it keeps its isolates and gains a kernel
  boundary."
- **Cloudflare Workers** is the one case where there is no process of the
  operator's. The platform runs the Worker. That makes Cloudflare a
  placement. workerd, which its README describes as "based on the same code
  that powers Cloudflare Workers", is still not one.

## Decision

### 1. A placement is where a process runs

The placement kinds are `microvm` and `compose`, which cloister builds and
starts, and `kubernetes`, `knative` and `cloudRun`, which it checks and
wires. `workerd` is not one. The parser refuses `kind = "workerd"` on a
placement row, and says what to write: place the bundle whose image runs
workerd.

Cloudflare is a placement of the forwarded class. Its manifest is the
wrangler file `cloister inspect --wrangler` already reads. This ADR does
not add the kind: no command lowers or checks a placement row for it yet,
and a kind that parses and is refused everywhere is what this section
removes. Until it is added, `inspect --wrangler` matches a script to a
bundle as it does now.

### 2. A bundle whose image runs workerd is a host

It is an `external` bundle, placed, limited and isolated like any other. It
says that its image runs workerd by naming its own Worker in that image's
config:

```toml
[[bundles]]
name = "cloister-router"
kind = "external"
workerdServiceName = "cloister"   # its image runs workerd; this is its Worker there
```

`workerdServiceName` keeps its name and gets one meaning: the name of the
bundle's Worker in its host's workerd config. Following workerd, the name
is private to that host. Two hosts may each have a Worker called
`cloister`.

### 3. A Worker that is not its host's own names its host

A bundle that runs as a Worker inside another bundle's workerd has kind
`workerd`, and names that bundle:

```toml
[[bundles]]
name = "tool-x"
kind = "workerd"
workerdServiceName = "tool-x"
tier = "cluster"

[bundles.workerd]
host = "cloister-router"          # the bundle whose workerd it runs in
```

This is the one place "inside" is written. Every question about it is asked
through one function, `hostOf`: the bundle itself when it runs a process,
and the bundle it names when it is a hosted Worker. Two bundles are in one
workerd when they have the same host, and never because each has a Worker's
name.

The parser holds the link, and refuses each of these by name:

- a `workerd` bundle with no `host`, or with no `workerdServiceName`;
- a `host` that is not declared, is the bundle itself, is another hosted
  Worker, or is a bundle that does not name a Worker of its own;
- two bundles of one host with the same Worker name;
- what only a process has, declared on a hosted Worker: a placement row, a
  port with a number or a socket, `perTenant`, an env row that is not bound to
  a connection. (A confinement facet was one too, until no bundle declared any:
  [ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §9.)

A hosted Worker holds connections the way its host's Worker does
(ADR-0075 §14). Each row under `[[bundles.workerd.env]]` bound to a
connection is a service binding of the row's name. It may declare one port,
with no number and no socket: its default entrypoint, which a Worker of the
same host reaches through a binding.

`entryPoint` on a `workerd` bundle is retired. Its comment said the path
was "compiled into the cloister-router workerd image", and nothing reads
it. A Worker's code is declared where workerd reads it, in its host's
config. The schema keeps the field's ordinal and the parser refuses a
value, as ADR-0075 §12 did for `[[wires]]`.

### 4. What a Worker has, it has through its host

**Placement.** A hosted Worker has no placement. Where it runs in an
environment is where its host is placed there.

**Isolation boundary.** ADR-0070 §3's second axis gains a layer, not a row.
A Worker's boundary is the V8 isolate, inside its host's boundary: the
hypervisor for a host in a microVM, the host kernel for one under compose.

**Limits.** A hosted Worker declares none. ADR-0088's limits bound a
process, so the host's bound every Worker in it together.

**Strength.** An edge is read through the hosts of its two ends.

- *Both ends in one host.* The edge does not leave the process. It is a
  service binding in that workerd, with no address. It is `capability`
  when the host's config gives the target Worker no other way in, which a
  rail holds: every service binding that designates the Worker is one
  generated from a declared connection to it, and every socket serves the
  host's own Worker, on a port the host declares. Until that rail is built
  the edge is `none` (ADR-0075 §3).
- *Ends in two hosts.* The edge is the edge between the two hosts in that
  environment, with the strength their placements give it. A Worker end
  does not weaken it: a Worker reaches the peer only through the binding
  generated for that connection (Inv 16), and a cluster-tier Worker has no
  other way out of its isolate (Inv 1 and Inv 17, as
  [ADR-0013](0013-slice-grant-enforcement.md)'s 2026-12-05 amendment
  corrected the first and added the second). It does not strengthen it
  either: the host's process dials the address, so what holds the edge is
  what holds the host's. *That holds where the host's process carries the
  edge for that Worker alone, which three things show (amended 2026-12-08,
  below).*
- *A hosted Worker is reached only from inside its host.* It has no
  listener. A caller outside the host dials a port, and the ports are the
  host's, so a connection from outside targets the host.

This settles ADR-0075 §4's "crediting workerd". There is no workerd
placement to credit. An edge inside one host is credited by the rail above,
and every other edge is its hosts'.

**Amended 2026-12-05, when the rail was built.** Building it showed three
things the first bullet leaves out.

- *An edge to the host's own Worker is `none`.* The rule above already
  gives this: the host's sockets serve that Worker, so the config does give
  it another way in. A binding to it from a Worker the host runs adds a
  caller and holds none back. Who else reaches it is what holds the host's
  ports, and those are other edges.
- *The command line is read too.* The config is not all a workerd process
  opens. `workerd serve --debug-port` "exposes a privileged interface that
  allows access to all services in the process", `--socket-addr` and
  `--socket-fd` move a listener, `--inspector-addr` enables the inspector
  protocol, and `--import-path` changes what the config's imports read. A
  host's `args` are workerd's command line (ADR-0075 §14), so the
  declaration states it. One shape is read:
  `serve [--experimental] <config-file>`. With any other the edge is
  `none`, and the reason names the argument that was not read. The options
  that open something are not listed, so one a later workerd adds is not
  read either. Every placement starts a host with the `args` it declares.
  Compose alone adds to them, and adds only the addresses of the host's
  connections, which a test holds on every rendered compose file.
  *Since [ADR-0075](0075-one-graph.md) §15 (2026-12-08) every placement
  adds them, and only them, through one function (`hostFlags`, `hostStart`
  since ADR-0075 §18).*
- *What the reading rests on.* `cloister cluster graph` reads
  `cluster.toml` only (ADR-0075 §3), so the strength is a function of the
  declaration: the host link, whether the target is the host's own Worker,
  and the host's command line (`insideHostHold`,
  `cli/lib/cluster/hosts.mjs`). The parser holds a connection's
  `minStrength` to the same function. The rail holds the config to what the
  function assumes, in the tree the image is built from. It is
  `lint:bundle-isolation` Inv 19:
  - the config names a hosted Worker once, as its service. The bindings to
    it are generated from the connections declared to it, so any other
    mention is a caller `cluster.toml` does not declare. The fields that
    designate a service are not listed: the rail refuses the Worker's name
    anywhere else in the evaluated config, and says where it is;
  - every socket serves the host's own Worker, at an address that is a
    port the host declares;
  - an edge inside a host whose config the rail does not read is refused.

  So `capability` here is a statement about an image built from this
  declaration, and the reason the graph prints says so. The graph cannot
  see which image a host runs. That is ADR-0075 §14's open item ("the tag
  still says nothing of the cluster"), and it bounds every binding of a
  host, not this reading alone. Until an image says which declaration it
  was built from, and something holds the two equal, a host started from
  another image is not what the graph describes. A bundle that runs
  workerd from a config cloister does not write stays outside all of this:
  `notme-identity` is one, names no Worker, and is read as any other
  process.
  *Since [ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md)
  §8 it is a statement about the config the cluster directory renders for
  the gateway's host, which every placement of that host gives it. An edge
  inside any other host is `none` (§4, "only a rendered config holds an
  edge", below).*

**Amended 2026-12-08, when a Worker's connection out of its host was
built.** A Worker inside a host may now declare a connection out of it
([ADR-0075](0075-one-graph.md) §15). The second bullet decides that the edge
is its host's, and every reader takes it so through one function,
`dialerOf` (`cli/lib/cluster/hosts.mjs`):

- *Where the edge runs is the host's.* Its placement is the edge's. Compose
  puts the host on the edge's network and mounts a socket's directory into
  it. The Kubernetes and Knative lowering admit the host's pods to the
  target. The microVM plan gives the host the connect grant, one per port,
  so a host and a Worker inside it that reach one port share it.
  `cluster up` starts the host after the target. `cluster k8s` and
  `inspect --env` read the address in the host's containers. The parser
  refuses what the host's placement cannot carry, naming the Worker and its
  host: a socket port unless the host is placed compose, and a Service
  cloister does not place unless it is placed kubernetes or knative.
- *What names the edge is the declaration's.* A connection is its `from`
  and its `name`, and the Worker is its `from`. Its binding's external
  service is `<worker>.<binding>`, and the NetworkPolicy that admits the
  host's pods is `cloister-allow-<worker>-<connection>`. Every message
  names the Worker, and the host that dials for it. *Amended 2026-12-30:* it is
  a rule of the target's one policy that admits them, and the policy says that
  the rule is for the Worker's connection
  ([ADR-0070](0070-placements-and-channel-strength.md) §4).

Building it showed that the second bullet's argument rests on more than it
states. "A Worker end does not weaken it" holds when the host's process
carries the edge for the declaring Worker alone. Three things show that, and
the declaration states each:

1. *One binding names the address.* The external service is the declaring
   Worker's, and Inv 16 holds that no two bindings reach one external
   service.
2. *Every other Worker in the process is cluster-tier.* Inv 1 and Inv 17
   hold a cluster-tier Worker to no way out of its isolate but its own
   bindings. No rail holds a Worker of another tier so. It can reach what
   the process reaches, the address this edge leaves through among them.
3. *The host's command line is read*, as for an edge inside a host.
   `--debug-port` reaches every service in the process, the external
   service this edge leaves through among them.

`leavingHostHold` (`cli/lib/cluster/hosts.mjs`) reads the three. When one
fails, the edge is `none`, and the reason says which. The parser refuses a
`minStrength` above `none` on such an edge in every placement, compose
included, since it is a fact of the declaration and not of a lowering. When
all three hold and the process runs other Workers, the graph's reason says
why they do not weaken the edge.

The process dials for every Worker in it, so the host's own edges rest on
the same three things, and this changes them too. An edge out of a host
whose command line is not read is `none`, whatever Workers the host runs,
and so is one out of a host that runs a Worker of another tier beside the
one that declares the edge. Both read the placement's strength before. The
declaring Worker's own tier does not cap its edges: it is the declared
caller. So a cluster-tier Worker inside the gateway would leave it at
`none`, because the gateway's own Worker is hypervisor-tier.

No committed `cluster.toml` changes meaning. None has a Worker inside a
host, and no edge in one leaves a host this reading caps. `cloister cluster
graph` prints the same for each of them, in every environment.

Two limits stay:

- *LLO's broker names an entry after its connection*, and listens on each
  endpoint once. A host and a Worker inside it that each bridge a
  connection of one name, or reach one bridged port, would be two entries
  it cannot tell apart, so `runtime plan` refuses both, by name
  (`lowerBridgedConnections`). The broker carries no edge yet: `cluster up`
  refuses a bridged edge until the host runtime starts a run with it
  (`cloister-f40a86`).
- *No CI job runs a Worker's edge out of its host*, in any placement. Tests
  hold what each placement writes for one against what it writes for the
  host's own edge, from one declaration.

**Amended 2026-12-09: the declaration is held to the config as well.**
Inv 19 held each socket in the config to a port the host declares, and
nothing held the other direction. `cluster.toml` gave the gateway an
`ipcSocket`, `/run/cloister-uds/router.sock`, that its config never served.
No connection dialed it, and compose mounted its directory into the gateway
for it. Four recipes copied the line.

Inv 19 now holds both directions. Every listener the host declares is a
socket its config serves: each `[[bundles.ports]]` row, its `ipcSocket` and
its `httpPort`, compared as written, as the sockets are. Fields that name
one listener are one listener. So the declaration and the config name the
same listeners, and a caller sent to one the host declares finds it served.
The gateway's `ipcSocket` is removed from `cluster.toml` and from the four
recipes.

A socket is still held to a port row only, since a connection's target is a
port (ADR-0075 §9). So a host that serves its `ipcSocket` declares a port row
for it too, and the rail says so. *Since ADR-0075 §22 a listener is a port row
and nothing else, so the rail reads the rows alone.*

The rail reads the repository's own `cluster.toml` and `config.capnp`. A
recipe runs the gateway image built from the repository's declaration, so it
is not held to that config. That is the open item this section names above:
an image does not say which declaration it was built from (ADR-0075 §14).
*Since ADR-0090 §8 the rail reads the config each cluster directory renders,
each recipe's included, and a recipe's gateway runs the one its directory
renders.*

**Amended 2026-12-09: only a rendered config holds an edge.** ADR-0090 took
what a cluster declares out of the gateway's image. `cloister cluster
generate` renders the workerd config of one host, the gateway's
(`gateway/config.capnp`, ADR-0090 §2). The parser refuses a placement of that
host that does not give it the file (§4), and the rails read the file each
cluster directory renders (§8). Two things follow for the graph.

- *An edge inside the gateway's host is read for the config it runs.* The
  2026-12-05 amendment's "an image built from this declaration" retires,
  because the image carries code and nothing a cluster declares (ADR-0090
  §1). `insideHostHold` and `leavingHostHold` name the config `cloister
  cluster generate` renders for the host.
- *Nothing renders any other host's config, so no rail reads it.* Both
  functions read which host is the gateway's from the declaration, through
  one predicate, `runsGateway` (`cli/lib/cluster/hosts.mjs`): the host whose
  own Worker is named `cloister`, the Worker the template runs the built code
  as. `gatewayHost` reads it too, and refuses two. In any other host:
  - an edge inside it is `none`. No config cloister writes carries its
    binding, and nothing reads what names the target in the config the host
    serves. Inv 19 (c) refused such an edge in this repository's clusters
    already. The graph now says the same of every cluster;
  - an edge out of it is `none` when its process runs another declared
    Worker. The first two of the three things above are held by Inv 16,
    Inv 1 and Inv 17, which read the gateway's host's config alone. When the
    declaring Worker is the only one in the process, the edge keeps the
    strength its placement gives it, as any process's does.

  The parser refuses a `minStrength` above `none` on either, through the
  same two functions. Each reads the command line first. `leavingHostHold`
  reads the other Workers' tiers next, then whether the config is rendered,
  and the reason names the first that fails.

The gateway's host is placed on compose only until another placement gives
it its config (ADR-0090 §4). So `capability` inside a host is read today in
a compose cluster, and nowhere else.

No committed `cluster.toml` changes meaning. In each, the gateway's host is
the only bundle that names a Worker. A second host whose config
`cloister cluster generate` renders stays open (ADR-0090, "Not decided
here"). It would need a directory of its own, and `runsGateway` would give
way to the set of hosts that have one.

### 5. An input's host is written the same way

An input's `tenancy.workerdId` names the bundle that hosts the input. Inv 6
resolves it to a bundle of any kind, so where a tenant runs another image,
the field names something that is not a workerd. It is written
`tenancy.host`, and `tenancy.sharesWorkerdWith` is written
`tenancy.sharesHostWith`. The old keys are retired as `entryPoint` is: the
schema keeps their ordinals, and the parser refuses a value and names the
key to write.

A host means one thing in both places: the bundle something runs inside. A
Worker's host runs workerd. An input's host is the bundle that serves it,
whatever that bundle runs.

#### Amended 2026-12-08: one reading of an input's host, and no inference

Building §5 found an input's host read in four places: the compose
emitter's `resolveTenancy`, which Inv 10 imported, and two copies in
`lint:bundle-isolation`, in Inv 6 and Inv 7. Each read three rungs: the
declared `workerdId`, else the bundle of the input's name, else the first
hypervisor-tier bundle declared. The third rung assumed the gateway, the
inference §3 retired for Workers, and it read the order bundles are
declared in. The root `cluster.toml` declares three hypervisor-tier
bundles; declaring `notme-identity` above `cloister-router` would have
moved three inputs into it. It also placed inputs where they do not run.
`llo` and `canonical-hours` are reached by URL, and `notme`'s images run in
`notme-identity` and `notme-proxy`, which the lock states per bundle. The
third rung put all three in the gateway, as inputs without a trusted tier
in a hypervisor-tier bundle, and Inv 6 exempted exactly that case from the
rule it broke.

Decided:

- One function reads an input's host: `inputHosts`, in
  `cli/lib/cluster/hosts.mjs`, for the parser, the compose emitter and
  Inv 6, 7 and 10. An input runs in the bundle its `tenancy.host` names,
  or else in the bundle of its own name. An input with neither runs
  outside the cluster, reached by a connection or a URL, and has no host
  in it. Nothing is read from a bundle's tier or from the order bundles
  are declared in.
- The parser refuses a `host` that is no declared bundle, and a retired key
  with a value, naming the key to write. It refuses `sharesHostWith` that
  names the input itself, a name that is no input, or an input that runs
  in another bundle. `sharesHostWith` places no input: it is a claim about
  the hosts the inputs declare, held to them.
- Inv 6 has no exemption. Its tier rule reads every input that runs in a
  bundle, however the host was read, and it refuses
  `trustedTier = true` on an input that runs in no bundle: the tier is
  its host's.
- Inv 7 aligns a tenant row when the bundle it reaches has the row's name
  (*or runs an instance for each tenant, since 2026-12-27, ADR-0075 §20*)
  and an input runs there. Its message says which of the two failed.
- A bundle with no image of its own derives one from the inputs that run
  in it only when they name one image (`linkedImages`,
  `cli/lib/oci-artifact.mjs`). Two images derive neither, and Inv 10 and
  the compose emitter name both. Before, the first input declared won.
  This amends [ADR-0038](0038-derive-bundle-image-from-packages.md)'s link
  from a bundle to its inputs.

What it changes in the committed clusters: `cloister-router`'s compose
service no longer carries a label naming `llo`, `notme` and
`canonical-hours`, in the root and `recipes/rosary-dev` clusters, and the
header line of each compose file says how inputs are read. Nothing read
that label. No image changes, because the gateway sets its own. No
committed `cluster.toml` writes a `tenancy` table, so none is rewritten.

### 6. The workerd driver runs inside another driver's node

ADR-0081 §1 says drivers "come one per placement" and lists workerd first.
A driver is one per way of running a bundle. Compose, microVM, and
Kubernetes with Knative each place a process. The workerd driver places
nothing: it runs Workers inside a process that another driver placed, or
inside Cloudflare. Its contract is unchanged: provide every declared need,
or refuse it by name.

## What each spelling becomes

| Today | After |
|---|---|
| placement `kind = "workerd"` | refused: place the host (§1) |
| bundle `kind = "workerd"`, host assumed | kept, with `host` required (§3) |
| `workerdServiceName`, presence read as "inside the gateway" | the Worker's name in its host's config, and nothing more (§2) |
| `tenancy.workerdId`, `tenancy.sharesWorkerdWith` | `tenancy.host`, `tenancy.sharesHostWith` (§5) |
| an input with no host and no bundle of its name, placed in the first hypervisor-tier bundle declared | runs outside the cluster (§5, amended 2026-12-08) |
| `[bundles.workerd] entryPoint` | retired: the host's config declares the code (§3) |

## Rails

- The parser's refusals in §1, §3 and §5, each tested by name.
- `lint:bundle-isolation` joins a Worker in a config to a bundle by host and
  name. One config is one process: the Workers a cluster claims in it
  belong to one host, as its own Worker or as Workers it hosts.
- The rail §4 names, before any edge inside a host reads `capability`. It
  is Inv 19 (§4, amended 2026-12-05), which also holds each listener the
  host declares to a socket its config serves (§4, amended 2026-12-09).
- A test holds `cloister cluster graph` to the emitters for an edge inside
  a host and for an edge that leaves one, as ADR-0075 §3 does for compose.
- One function, `leavingHostHold`, reads an edge out of a host for the
  graph and for the parser's `minStrength` check (§4, amended 2026-12-08).
  Inv 1, Inv 16 and Inv 17 hold what it reads of the config.

## Consequences

- No committed `cluster.toml` changes meaning. None has a `workerd`
  placement, a hosted Worker, or a `tenancy` table. The gateway's five
  edges keep the strengths `cloister cluster graph` prints today, because
  they were already its host's.
- A bundle can no longer be both started as a container and bound inside
  the gateway. The test that declared one is rewritten to declare a hosted
  Worker.
- A cluster with two workerd processes can name a Worker in each.
- ADR-0070's tables, ADR-0075 §4 and §14, ADR-0081 §1, ADR-0030 §A5 and
  `CLAUDE.md` carry a dated note that points here.
- The published `cluster.toml` schema changes: its description of a
  placement's `kind` no longer lists `workerd`, `[bundles.workerd]` gains
  `host` and `env`, and `tenancy` gains `host` and `sharesHostWith`.

Not decided here:

- Cloudflare as a placement kind (§1).
- A named entrypoint of a Worker, and RPC over a binding. A hosted Worker's
  one port is its default entrypoint.
- A Durable Object class of a hosted Worker, bound from another Worker. It
  is a way into the Worker that no connection declares, so Inv 19 refuses
  it with every other mention of the Worker's name (§4, amended).
- A host's port served by a Worker it hosts. A socket serves the host's own
  Worker.
- Building a hosted Worker's service into its host's config from the
  declaration. The config declares it by hand, and the bundle claims it.
- Which config belongs to which host when a cluster has more than one
  workerd image. The rails read the config each cluster directory renders
  for the gateway's host
  ([ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md)
  §8), and the graph reads an edge inside any other host, or out of one
  that runs another Worker, as `none` (§4, "only a rendered config holds an
  edge").

## Alternatives considered

- **Keep `workerd` a placement and special-case it.** Each consumer of a
  placement (strength, boundary, limits, the emitters) would need to know
  that this one is inside another. That knowledge is the host link, written
  once per consumer and declared nowhere.
- **Infer the host: the gateway, or the hypervisor-tier bundle.** That is
  what the tree does now. It is wrong as soon as a cluster has two workerd
  processes, and it is how one bundle came to be declared as both a
  container and a Worker.
- **Declare every Worker as a bundle of its own, the host's included.** A
  gateway would be two bundles, a process and its Worker, in every cluster.
  They ship as one image and are one unit of deployment, which is what a
  bundle is.
- **A `runtime = "workerd"` field on the host.** Naming its Worker already
  says it, in every cluster written so far. A second field would say the
  same thing twice.
- **Leave `tenancy.workerdId` alone.** It works. Its name says the bundle
  is a workerd, and the reader this ADR is written for would believe it.

## Built

| Part | State |
|---|---|
| §1 `workerd` refused as a placement kind | built: the parser refuses the row and says what to place |
| §2, §3 `host`, `hostOf`, the parser's refusals, `entryPoint` retired | built: `cli/lib/cluster/hosts.mjs`. `cli/test/cluster/hosts.test.mjs` holds each refusal by name |
| §3 a hosted Worker as a connection end | built: an edge inside its host is a service binding the workerd driver writes into the host's config, and one out of it is its host's, given its address on the host's command line in every placement (§4, amended 2026-12-08). The parser refuses a row of a hosted Worker that is not a binding to a connection (a literal, a secret, a path) |
| §4 a Worker's connection out of its host, in every placement | built, for the host's own Worker ([ADR-0075](0075-one-graph.md) §15) and for a Worker inside it (§4, amended 2026-12-08): compose, the Kubernetes and Knative lowering and the microVM plan each give the binding its address on workerd's command line, after the host's args, through one function (`hostStart`), and none writes a variable for a Worker but the authority of each address the gateway's own reaches ([ADR-0075](0075-one-graph.md) §18). `inspect --env` holds each flag to the connection's target in that environment. Not run in a cluster or a microVM in CI |
| §4 placement, boundary and limits read through the host | built: the graph, compose, the Kubernetes and Knative lowering, the microVM plan, `cluster up` and the topology page read through `hostOf`. None writes anything for a hosted Worker or for an edge inside a host, and a test holds each to that. Each lowers a Worker's edge out of its host as the host's own (`dialerOf`), and a test holds each to what it writes for the host's |
| Rails: a Worker in a config joined to a bundle by host and name | built: `lint:bundle-isolation` holds the host link by the parser's rule, joins by host and name, and refuses a config whose Workers two hosts claim. Inv 18 holds each bundle of the config's host that names a Worker to a Worker service the config declares |
| §4 strength of an edge inside a host, and its rail | built, as §4's amendment says: `insideHostHold` reads the strength from the declaration, for the graph and for the parser's `minStrength` check, and `lint:bundle-isolation` Inv 19 holds the config to it. No committed cluster has such an edge. Inv 19 holds the gateway's one socket to its declared port on the shipped tree, and, since 2026-12-09, each listener the gateway declares to a socket its config serves |
| §4 only a rendered config holds an edge | built, as §4's second amendment of 2026-12-09 says: `insideHostHold` and `leavingHostHold` name the config `cloister cluster generate` renders, and read an edge inside, or out of, a host that `runsGateway` does not name as `none`, for the graph and for the parser's `minStrength` check. `cli/test/cluster/hosts.test.mjs` and `cli/test/cluster/graph.test.mjs` hold both readings, and the gateway's host reads `capability` in compose only |
| §4 a cluster-tier Worker inside a host has no way out but its bindings | built: the emitter writes the no-network Worker into every config, and Inv 1 holds a cluster-tier Worker to it and to setting no compatibility flag ([ADR-0013](0013-slice-grant-enforcement.md), 2026-12-06 amendment). `cli/test/cluster/gateway-config.test.mjs` takes one declaration of a host and a cluster-tier Worker inside it: the rail accepts it, its config is written (by the render, since [ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md)), and the pinned workerd runs it. The host's binding reaches the Worker, and the Worker's `fetch()` and `connect()` reach nothing. Its compatibility date is read by the flags workerd turns on at it, and admitted when each has been read (the same ADR's second amendment of that date). That amendment found that a binding to a hosted Worker reaches every method of its entrypoint, which no declaration narrows |
| §4 strength of an edge between two hosts, with a hosted Worker at one end | built, as §4's amendment of 2026-12-08 says: the edge is its hosts', and `leavingHostHold` makes it `none` where the host's process is not shown to carry it for the declaring Worker alone, for the graph and for the parser's `minStrength` check. The same reading holds the host's own edges. A connection from outside still targets the host |
| Rails: `cloister cluster graph` held to the emitters for an edge inside a host and one that leaves it | built. `cli/test/cluster/gateway-config.test.mjs` writes a host's config and its compose file from one declaration and requires what the graph says of both edges to be in them. `cli/test/cluster/graph.test.mjs` requires, on every rendered compose file, that a host runs the command it declares followed by one address per connection, where the graph says that edge is carried |
| §5 `tenancy.host`, `tenancy.sharesHostWith` | built, as §5's amendment of 2026-12-08 says: `inputHosts` (`cli/lib/cluster/hosts.mjs`) is the one reading, for the parser, the compose emitter and `lint:bundle-isolation` Inv 6, 7 and 10. `cli/test/cluster/hosts.test.mjs` holds each refusal by name, and `lint/test/bundle-isolation.test.mjs` the rail's |
| §6 the notes in ADR-0070, ADR-0075, ADR-0081, ADR-0030 and `CLAUDE.md` | written with this ADR |

What the built parts do not reach yet:

- `cloister inspect` reads no workerd config. An edge inside a host is
  checked where the inputs hold the source's Worker, by that Worker's
  bindings. Anywhere else it is reported `unknown`, as the service binding
  it is. A Worker in the inputs is joined to a bundle only when exactly one
  bundle matches it, and a hosted Worker is never matched to a workload of
  its name.
- The rails read one config for each cluster directory, the
  `gateway/config.capnp` it renders for the gateway's host (ADR-0090 §8,
  built). A Worker in another bundle's workerd is reported as not read, and
  an edge inside that workerd is refused (Inv 19), because nothing would
  hold what the graph says of it.
- An edge inside a host is read for the config its cluster directory
  renders for it, and only the gateway's host has one (§4, "only a rendered
  config holds an edge"). An edge inside any other host is `none`, and so is
  one out of it that its process dials beside another Worker.
- Nothing builds the code of a Worker a host runs for another bundle. The
  build writes the modules wrangler bundles into one list, the host's own
  Worker's, which the template marks
  ([ADR-0017](0017-emit-workerd-config-generator.md), 2026-12-06 amendment).
  A hosted Worker's modules are the files `config.capnp` names for it.

[ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md)
(2026-12-09) decides the second and third for the gateway's host: it runs
the `gateway/config.capnp` its cluster directory renders, every placement
gives it that file, and the rails read each cluster directory's.
