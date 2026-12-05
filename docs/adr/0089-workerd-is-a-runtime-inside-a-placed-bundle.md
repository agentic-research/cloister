---
title: "ADR-0089: workerd is a runtime inside a placed bundle, not a placement"
status: Accepted (2026-12-05)
date: 2026-12-05
tags: [cluster-toml, placements, workerd, workers, strength, tenancy, drivers]
tracking-bead: cloister-ca2582
relates_to:
  - 0013-slice-grant-enforcement.md
  - 0030-multi-workerd-tenant-isolation.md
  - 0070-placements-and-channel-strength.md
  - 0075-one-graph.md
  - 0080-the-host-runs-the-platform-every-bundle-is-a-guest.md
  - 0081-cloister-is-a-core-drivers-and-features.md
  - 0088-a-bundles-cpu-and-memory-are-declared-once-and-applied-exactly.md
---

# ADR-0089: workerd is a runtime inside a placed bundle, not a placement

## Status

Accepted (2026-12-05). The owner asked: "Are we correct keeping workerd on
same hierarchy as rest? It feels like maybe not." It is not, and this says
where it belongs.

It amends [ADR-0070](0070-placements-and-channel-strength.md) §2 to §4,
[ADR-0075](0075-one-graph.md) §4 and §14,
[ADR-0081](0081-cloister-is-a-core-drivers-and-features.md) §1 and
[ADR-0030](0030-multi-workerd-tenant-isolation.md) §A5. The table at the end
says what is built.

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
  port with a number or a socket, `perTenant`, a confinement facet, an env
  row that is not bound to a connection.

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
  what holds the host's.
- *A hosted Worker is reached only from inside its host.* It has no
  listener. A caller outside the host dials a port, and the ports are the
  host's, so a connection from outside targets the host.

This settles ADR-0075 §4's "crediting workerd". There is no workerd
placement to credit. An edge inside one host is credited by the rail above,
and every other edge is its hosts'.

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
| `[bundles.workerd] entryPoint` | retired: the host's config declares the code (§3) |

## Rails

- The parser's refusals in §1, §3 and §5, each tested by name.
- `lint:bundle-isolation` joins a Worker in a config to a bundle by host and
  name. One config is one process: the Workers a cluster claims in it
  belong to one host, as its own Worker or as Workers it hosts.
- The rail §4 names, before any edge inside a host reads `capability`.
- A test holds `cloister cluster graph` to the emitters for an edge inside
  a host and for an edge that leaves one, as ADR-0075 §3 does for compose.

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
- A host's port served by a Worker it hosts. A socket serves the host's own
  Worker.
- Building a hosted Worker's service into its host's config from the
  declaration. The config declares it by hand, and the bundle claims it.
- Which config belongs to which host when a cluster has more than one
  workerd image. The rails read this repository's gateway config.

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
| §3 a hosted Worker as a connection end | built for an edge inside its host: the workerd driver writes it into the host's config as a service binding, and the parser refuses a row of a hosted Worker that is not a binding to a connection (a literal, a secret, a path). Not built: a hosted Worker's connection out of its host. The parser refuses it by name, because no placement gives that binding an address yet |
| §4 placement, boundary and limits read through the host | built: the graph, compose, the Kubernetes and Knative lowering, the microVM plan, `cluster up` and the topology page read through `hostOf`. None writes anything for a hosted Worker or for an edge inside a host, and a test holds each to that |
| Rails: a Worker in a config joined to a bundle by host and name | built: `lint:bundle-isolation` holds the host link by the parser's rule, joins by host and name, and refuses a config whose Workers two hosts claim. Inv 18 holds each bundle of the config's host that names a Worker to a Worker service the config declares |
| §4 strength through the host, and the rail for an edge inside one | not built: an edge inside a host reads `none`, and a `minStrength` above it is refused |
| Rails: `cloister cluster graph` held to the emitters for an edge inside a host and one that leaves it | not built |
| §5 `tenancy.host`, `tenancy.sharesHostWith` | not built |
| §6 the notes in ADR-0070, ADR-0075, ADR-0081, ADR-0030 and `CLAUDE.md` | written with this ADR |

What the built parts do not reach yet:

- `cloister inspect` reads no workerd config. An edge inside a host is
  checked where the inputs hold the source's Worker, by that Worker's
  bindings. Anywhere else it is reported `unknown`, as the service binding
  it is. A Worker in the inputs is joined to a bundle only when exactly one
  bundle matches it, and a hosted Worker is never matched to a workload of
  its name.
- A host's own Worker reaches a bundle outside its host through an external
  service whose address the placement gives on workerd's command line
  (ADR-0075 §14). Only compose and `task serve:local` write that flag. The
  Kubernetes and Knative lowering and the microVM plan write the row as an
  environment variable, which a Worker does not read, so the dial fails at
  the address no placement wired.
- The rails read one config, this repository's gateway's. A Worker in
  another bundle's workerd is reported as not read.
