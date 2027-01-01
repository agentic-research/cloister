---
title: "ADR-0091: a port served on loopback alone is presented by its placement"
status: Accepted (2026-12-27)
date: 2026-12-27
tags: [cluster-toml, placements, compose, networks, strength, workerd, drivers]
tracking-bead: cloister-ca2582
relates_to:
  - 0070-placements-and-channel-strength.md
  - 0075-one-graph.md
  - 0078-needs-are-declared-once-every-placement-provides-them.md
  - 0080-the-host-runs-the-platform-every-bundle-is-a-guest.md
  - 0083-every-placement-runs-images-by-digest-resolved-for-you.md
---

# ADR-0091: a port served on loopback alone is presented by its placement

## Status

Accepted (2026-12-27). It takes the second of the two ways
[ADR-0075](0075-one-graph.md) §16 names to take mache out of the gateway's
network namespace. It retires the declaration ADR-0075 §8 added
(`sharesNetworkOf`), and amends
[ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §5,
which says where each placement has a process listen.

## Context

Some programs serve on loopback alone, whatever address they are told. mache is
one: its `serve` refuses any other before it starts (ADR-0075 §16). That is a
safe default for a program that asks its caller for no credential.

Where such a program runs decides who reaches it. In a microVM the runner
presents the port at the guest's own loopback (confinement/v1 §6, `guestPort`),
so what the bundle's peers dial and what its program binds are two things, and
the runner joins them. A container has no such thing: it is reached at the
addresses of its networks, and never at its loopback.

So under compose mache ran inside the gateway's network namespace, by a row the
operator wrote (`sharesNetworkOf`, ADR-0075 §8). The gateway then reached it at
`127.0.0.1`, and mache was on every network the gateway was on, with no
connection to what is there. That is why no edge of this repository's cluster was
held: `cloister cluster graph` said `none` of the gateway's connections to mache,
to rosary and to notme-identity, and named mache as the reason for each
(ADR-0075 §16, §19). It was one bundle's need, and every edge paid for it.

## Decision

### 1. The port says it

A port whose program serves it on loopback alone says so:

```toml
[[bundles.ports]]
name = "mcp"
port = 7532
appProtocol = "art.http"
expose = "cluster"
loopbackOnly = true
```

It is a fact about the program and not about where it runs, so it is written
once, on the port, and each placement answers for it. The program is told
`127.0.0.1` in every one (`${CLOISTER_ADDR_mcp}`, ADR-0078 §5), and what presents
the port to the bundle's peers is the placement's:

| Placement | What presents the port |
|---|---|
| microvm | the runner, as it presents every port of a guest (confinement/v1 §6, `guestPort`) |
| compose | a relay in the bundle's network namespace (§2) |
| a run on this host (`task serve:local`, `task cluster:dev`) | nothing need: the bundle's peers are on the same loopback |
| kubernetes, knative, cloudRun | nothing does yet, so the declaration is refused (§5) |

A port no peer reaches (`expose = "none"`) needs none of it, in any placement.

### 2. Compose presents it with a relay

Compose runs one more container for each such port, named for the bundle and the
port with a dot between them (`mache.mcp`), which no bundle's name holds. It
listens at the port's own number on every address of the bundle's network
namespace, and hands each request to the program on that namespace's loopback.
So a peer dials what it dials of any port, `mache:7532`, and nothing else in the
cluster says that a relay is there.

Linux gives one number to one of the two: where `127.0.0.1:7532` is bound,
`0.0.0.0:7532` is refused. So the program is told another number, the next one
up that no port of the bundle has (`relayedPorts`,
`cli/lib/cluster/connections.mjs`). That is ADR-0078 §5's rule at work, which has
the placement give a listener its address, and it is why a bundle whose arguments
and env rows take neither the port's address nor its number is refused (§5).

**What it runs.** The image the bundle that runs the gateway's Worker runs, by
the same reference, with `workerd serve` and a config that image carries
(`relay.capnp`): one socket, one external service, no Worker and no binding.
Compose gives it both addresses on its command line, as it gives the gateway its
peers' (ADR-0075 §14). So no other image is pinned, built or read for it. workerd
relays HTTP and nothing else, so a port of another protocol is refused (§5). The
relay writes `Host: localhost`, as a call over a unix socket does (ADR-0075 §18):
a request names the program as one made on its own loopback would.

### 3. The relay holds the bundle's network namespace

The relay is on the bundle's networks, under the bundle's name, and the bundle's
own container joins its network namespace, as the containers of a pod share the
pod's. The relay of a second such port joins it too, and each instance of a
per-tenant bundle has relays of its own.

It is this way round because a container that is started again has a new network
namespace, and one that had joined the old one stays there. The program is the
one more likely to end: it does the work, and it is the bundle's. When it is
started again it joins the relay's namespace, and its peers find it as they did.

When the relay is the one that ends, `compose up` starts it again and leaves the
bundle's container running in the namespace the relay had, where nothing reaches
it: the gateway finds the relay, and the relay finds no program (watched in CI on
2026-12-27, Docker 29.4.2 with Compose 5.1.3). So `cloister cluster up` looks for
a container left so, by what the engine says of when each was started, and stops
it first (`leftBehind`, `cli/lib/cluster/compose-containers.mjs`). Where the
engine does not say, it stops the container too, which costs it a restart. Then
neither runs, and compose makes the two anew, in order
([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §8).

*Amended 2026-12-30:* the two are replaced together too. Compose makes a
container anew where its service is not what its files say now, and `cluster up`
names a service's image by the digest it resolved. A relay runs the gateway's
image, so each build of that image is a new relay. Docker removes the old one
from under the bundle, whose container compose then makes anew. podman removes no
container whose network namespace another has joined, and `compose up` ends there:
"has dependent containers which must be removed before it", with the relay stopped
(measured on 2026-12-30 with Docker 29.4.2 and podman 5.7.0, each with six
releases of Compose from 2.20.3 to 5.1.3). So `cluster up` stops and removes the
bundle's container first, on every engine, and compose replaces the relay. What
compose will replace is compose's to say: it records the hash of a service on
each container it makes, and `compose config --hash` gives the hash of each
service as the files are now. Where compose does not say, the bundle's container
is stopped, which costs it a restart.

*Amended 2026-12-31:* so is the gateway. A relay that is made anew may have
another address, and the gateway's workerd looks up each peer's once, as it
starts ([ADR-0075](0075-one-graph.md) §23). *Withdrawn 2027-01-01:* its workerd
looks a peer's name up when it dials it, so the gateway is left running
(ADR-0075 §24).

### 4. No bundle joins another's network namespace

`sharesNetworkOf` is retired: a value is refused, and the refusal says what to
declare instead. mache was its one user in a cluster this repository ships, and
its reason is now stated where it belongs. A container that joins another's
namespace reaches all that the other does, which no declaration grants and which
the graph could only report.

So each bundle has a network namespace of its own under compose, a network is its
two ends' alone (ADR-0075 §6, §7), and every such edge is `capability`. A cluster
written before ADR-0075 §16, with no placement row and a bundle named mache, is
still refused when it is parsed, and is told both answers: that mache's port is
served on loopback alone, or where mache runs.

### 5. What is refused

By name, when `cluster.toml` is read, unless it says otherwise here:

- on a port served on a unix socket, which is on no network, and on a port of a
  Worker inside another bundle's workerd, which has no listener;
- where a peer is to reach the port and the bundle is placed `kubernetes`,
  `knative` or `cloudRun`. A second container of the pod could run the same
  relay. Nothing here needs it yet;
- under compose, on a port whose label is neither `art.http` nor
  `art.mcp-jsonrpc`, the two workerd carries;
- under compose, where neither the bundle's arguments nor an env row's value
  takes the number the program is told;
- when the compose file is written, in a cluster where no bundle runs the
  gateway's Worker, which has no image for the relay to run.

### 6. This repository's clusters

mache's port is `loopbackOnly` in this repository's cluster and in each recipe
that runs it. The gateway's edges to mache, to rosary and to notme-identity are
`capability` under compose, and each asks for it (`minStrength`), so
`cluster generate` refuses a change that weakens one.

## Alternatives

- **mache listens where it is told, or on a unix socket.** The one ADR-0075 §16
  preferred, since it adds no process. It is mache's change, and it stays the
  better end: the row then says nothing of loopback, and the relay goes with it.
  Meanwhile every edge of the gateway's waited on it.
- **The relay serves a unix socket.** It would have held the edge in a directory,
  with no network between the two. It was built first and tried: workerd leaves
  its socket's file behind when it stops, and one started again over that file
  ends at once (`Address already in use`), so a relay that ended could not be
  started again in place.
- **The relay at a number of its own, and the program at the port's.** A peer
  would dial a number no declaration names, and an operator reading `cluster.toml`
  would not find it.
- **The program holds the namespace, and the relay joins it.** A program that
  ended would leave its relay behind, and the program is the one more likely to
  end (§3).
- **Credit the edge to mache as it stood.** With mache on loopback and only the
  gateway in its namespace, nothing else reached mache. That holds one edge of
  the three, and leaves mache on the networks of the other two.

## Consequences

- mache reaches the gateway's own listeners and nothing else of the cluster's. A
  network joins its two ends both ways, as the graph says of each edge.
- One more container runs for each such port, and for each tenant's instance of
  it.
- The relay's config is in the gateway's image, so an operator builds that image
  again (`task image:load`) before a cluster with such a port starts.
- A `cluster.toml` that sets `sharesNetworkOf` is refused until it says
  `loopbackOnly` on the port instead.
- An operator who starts the compose file with compose alone, after its relay has
  ended, restarts the relay (`docker compose restart mache.mcp`), which compose
  follows with what joined it. On podman one who does so after a build of the
  gateway's image removes the bundle's container first (§3). `cloister cluster
  up` does all of it unasked.

## What holds it

- The rules of §1, §2 and §5: `cli/test/cluster/listen-addresses.test.mjs` and
  `cli/test/cluster/hosts.test.mjs`, and the compose file's shape
  `cli/test/cluster/emit-compose.test.mjs`.
- The relay: `gen/test/emit-workerd-code.test.mjs` starts the pinned workerd with
  the command the compose file gives it and the config the image's build puts in
  the image, and asks a program on loopback through it. The program is asked as
  on its own loopback, an answer is handed back as it arrives, and a program that
  is gone gets its caller a closed connection.
- A container left behind, and one whose relay is replaced:
  `cli/test/cluster/compose-containers.test.mjs` and
  `cli/test/cluster/compose-up.test.mjs`. The `compose-hold` CI job builds the
  image a relay runs again and starts the cluster over the one that runs, on
  Docker and on podman (`dev/compose-up-images.mjs`).
- All of it on running containers: the `compose-serves` CI job starts this
  repository's cluster from the images it pins, dials each edge's target from
  every other network namespace of the cluster, and kills each container in turn
  and starts it again with `cloister cluster up`. What is made anew is what was
  killed and what had something of it (§3), and a tool of it is called after
  each. The gateway comes last, since it keeps what an upstream lists for a
  while and a listing may be from before the kill.
