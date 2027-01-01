---
title: "ADR-0075: One graph: a wire is an edge, and every edge states what holds it"
status: Accepted (2026-12-30)
date: 2026-11-19
tags: [cluster-toml, connections, wires, strength, compose, placements, dx]
tracking-bead: cloister-ca2582
relates_to:
  - 0013-slice-grant-enforcement.md
  - 0069-declared-connections.md
  - 0070-placements-and-channel-strength.md
  - 0074-the-graph-is-derived-cluster-toml-holds-intent.md
---

# ADR-0075: One graph: a wire is an edge, and every edge states what holds it

Tracking bead: `cloister-ca2582`. Builds on
[ADR-0070](0070-placements-and-channel-strength.md) and
[ADR-0074](0074-the-graph-is-derived-cluster-toml-holds-intent.md).

## Context

cloister is one idea: you declare which bundle may reach which, and the place
each bundle runs is made to enforce that, at a strength cloister states.

The code does not yet say it as one idea. `cluster.toml` has two ways to
write an edge:

- `[[connections]]` (ADR-0069): from a bundle, to a bundle's port, per
  environment. It has a strength (ADR-0070 §3) and may demand one with
  `minStrength`. `cluster k8s`, `cluster lower` and `inspect` read it.
- `[[wires]]`: a binding on one bundle that reaches another. The gateway's
  own cluster is written this way. `cluster up` reads it, through the compose
  emitter.

They are the same statement. But this repository's own `cluster.toml` has
four wires and no connection, so the graph commands show nothing for the
system cloister itself runs as, and nothing says what holds a wire.

Looking at what does hold one gives the second reason for this ADR. Under
`cluster up`, the compose emitter gives every container the one socket
volume, and that volume holds every bundle's socket. A wire decides the
address its source is handed. It does not stop a bundle with no wire from
opening the same path. A target reached over HTTP is in the same position:
it listens on a network compose shares.

The bundle-isolation rails (Inv 1, 4 and 5) are real, and they are about
something else. They hold the *Worker's* bindings to the wires: what the
gateway's own code can name. They do not bound what a container beside it
can dial. Both facts are true at once, and only the first was written down.

## Decision

### 1. There is one graph

An edge is "this bundle may reach that one". A `[[connections]]` row and a
`[[wires]]` row each declare one. Every command that shows or checks edges
reads both.

`cloister cluster graph --env <name>` prints it: each connection that has a
target in the environment, and each wire. It reads `cluster.toml` only, and
writes and starts nothing.

### 2. Every edge states three things

| | |
|---|---|
| carrier | how the edge is carried where it runs |
| strength | what stops a bundle that is **not** the declared caller: `none`, `policy` or `capability` (ADR-0070 §3) |
| why | the mechanism, or the absence of one, in a sentence |

### 3. A strength is what is written today, never what is meant

ADR-0070 §3 already says a placement is `none` until it is lowered with a
mechanism that enforces something. This ADR applies that rule to wires:

- **A wire under compose was `none` for every target** when this ADR was
  written: one socket volume in every container, and one shared network. §5
  changes the socket half. A target reached over an HTTP port is still
  `none`.
- **An edge no emitter joins is `none`**, and names the missing emitter. A
  connection across two placements that cannot be joined is the case today.
- **An edge below its `minStrength` is marked.** `cluster k8s` already refuses
  one when it lowers; the graph shows it without lowering.

What the graph says about a wire is a claim about the compose emitter, so a
test holds the two together. It first read the committed
`cluster.compose.yaml` and failed when a container stopped mounting the
shared volume. Since §5 it reads every committed compose file, works out
from the `volumes:` lines alone who can open each socket, and requires the
graph to agree.

### 4. What this ADR does not decide

Three things follow, and each changes something an operator runs, so each
needs its own decision:

1. **Holding a wire under compose.** Decided for sockets in §5 and for a
   target reached over HTTP in §6.
2. **Writing a wire as a connection.** Today a bundle that is not placed
   cannot be a connection end, and a wire cannot ask for a `minStrength`. One
   vocabulary would let the gateway's own edges demand a strength like any
   other. §7 makes it possible, with no schema change. The gateway's own
   wires are not rewritten there.
3. **Crediting workerd.** ADR-0013 makes a service binding the only way one
   Worker reaches another, and ADR-0070 §3 names `capability` as what a
   workerd placement is meant to deliver. `strengthOf("workerd")` is still
   `none`, because no emitter lowers a connection to a binding and checks it.
   Until one does, the rule in §3 keeps it `none`.
   *Since §14 the emitter lowers a Worker's connections to bindings and Inv
   16 checks them. What crediting still needs is in §14's "Not done".*
   *Since [ADR-0089](0089-workerd-is-a-runtime-inside-a-placed-bundle.md)
   there is no workerd placement to credit. An edge inside one host is
   credited by the rail that ADR's §4 names, and every other edge is its
   hosts'. The rail is built (Inv 19): an edge to a Worker a host runs for
   another bundle reads `capability`, for an image built from the
   declaration, and one to the host's own Worker reads `none`.*
   *Since [ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md)
   §8 the `capability` is for the config the cluster directory renders for
   the gateway's host, the one host it renders a config for. An edge inside
   any other host reads `none` (ADR-0089 §4, "only a rendered config holds
   an edge").*

### 5. Amendment (2026-11-19): a socket directory is the grant

Decided, with the operator's go-ahead to move socket paths.

**The rule.** `emit-compose` gives each directory that holds an `ipcSocket`
its own tmpfs volume, and mounts it into

- every bundle that binds a socket in that directory, and
- every bundle with a wire to one of those bundles,

and into nothing else. A bundle that binds no socket and has no such wire
mounts no socket volume at all.

**What a wire's strength then is.** For a wire to a bundle with a socket:

| Who mounts the target's socket directory | Strength |
|---|---|
| the target and its declared callers only | `capability` |
| anyone else (it binds its own socket there, or has a wire to another bundle that does) | `none`, and that bundle is named |
| the wire's binding is shared by several tenants of a `perTenant` target | `none`: the source is handed the bundle's declared socket, which no tenant's instance binds |
| the source has no container of its own | `none`: there is nothing to mount it into |

So holding is opt-in by path and needs no schema field. A cluster whose
sockets all sit in one directory keeps working and is told, per wire, who
else can open the socket. Putting a bundle's socket in a directory of its own
is what holds it. The emitter and the graph read one function
(`cli/lib/cluster/socket-dirs.mjs`), so they cannot describe different files.

**What §4.1 got wrong.** It said "mounted only into its two ends". The
gateway is workerd and cannot open a Unix socket: the companion opens it on
the gateway's behalf (ADR-0005, ADR-0051). The companion is therefore a
caller of every socket the gateway uses, and that is an edge. *§13 corrects
the premise: workerd dials a unix socket through an external service whose
address is `unix:<path>`, and since §14 the gateway dials the sockets its
connections name that way. The companion opens whichever socket a request
names, and that is still an edge.* It is now
declared as one in this repository's `cluster.toml` (`notme-proxy → rosary`),
which is what puts the directory in the companion's container *(until
2026-12-27, when the companion left that file: §13)*. An edge the
graph did not show was the reason one volume had to be everywhere.

**What this does not claim.**

- A declared caller that relays requests extends its reach to whoever can
  reach it. The companion opens the socket path a request names. Who can
  reach the companion is the companion's own edge, with its own row.
- A wire to a target reached over HTTP is not covered here. §6 is.
- A socket path that is relative, directly under `/`, or in a directory whose
  name compose's mount syntax would misread is refused, naming the bundle.

**Tenants.** A `perTenant` bundle runs one container per tenant. Each binds
the bundle's socket file in a directory of the tenant's own,
`<dir>/<tenant>/<file>`, handed to it as `TENANT_SOCKET`; the tenant used to
be a tag in the file name, in one directory every instance mounted. A wire
whose binding is one tenant's is judged against that tenant's directory, so
it can be `capability`, and one tenant's instance has no path to another's
socket. A tenant name that cannot be a directory name is refused.

**Checked against running containers.** `task smoke:compose-hold` emits
`test/e2e/compose-hold/cluster.toml`, starts it, and has every bundle try
every wired socket. A declared caller connects. Where the graph says
`capability`, a bundle with no wire gets `FileNotFoundError`: the path is not
in its container. Where the graph says `none` and names a bundle, that bundle
connects. Each tenant's instance tries the other's socket and finds no such
path. The run fails if it saw no refusal, no named entry, or fewer than two
tenants. It is a CI
job and one of the jobs `ci-ok` needs.

**What moved.** In this repository: rosary's socket, to
`/run/cloister-uds/rosary/rosary.sock`; the two tenants of
`recipes/multi-tenant-smoke`, to a directory each. The volume is no longer
named `cloister-uds`; each is named for its directory. The companion's socket
did not move, because its image declares that path.

### 6. Amendment (2026-11-19): a network is the grant, and ports publish on loopback

Decided, with the operator's go-ahead to publish on loopback by default.

**The rule.** A wire to a bundle with no socket is carried over HTTP to the
target's service name. `emit-compose` gives each such pair of bundles a
bridge network of its own and attaches the two ends to it. Two callers of
one target get a network each, so they do not reach each other. A service on
no such network gets one to itself. No service is left on compose's
`default` network, which every service used to share.

**Published ports.** A port published on every interface is reachable from
every container through the host's address, whatever network that container
is on, which would undo the networks. So every port is published on
`127.0.0.1`. This is also what `cluster up` already does for an `edge` port.
An operator who wants a port on the LAN says so in a compose overlay. Which
ports are published at all is ADR-0069's `expose`: only one declared `edge`
(ADR-0069 §2, amendment of the same date).
`init --port` rewrites the host half of that entry, builds the text it looks
for from the emitter's own function, and now fails if it finds none; it used
to replace nothing and report success. (Superseded 2026-12-09: `init --port`
declares the host port in the scaffold's `cluster.toml`, and the compose file
is rendered from it. ADR-0069 §2, amendment of that date.)

**What a wire's strength then is.** For a wire carried over HTTP:

| | Strength |
|---|---|
| only its two ends are on the network | `capability` |
| a container shares the network namespace of an end, and so is on the network too | `none`, and that container is named |
| the target runs inside its caller's namespace and is reached at 127.0.0.1 | `none`: who else reaches it depends on the address it listens on, which compose does not constrain |
| the address compose hands the source is one nothing answers at (the target is one container per tenant, or is inside another bundle's namespace) | `none` |

**What this does not claim.**

- A network joins its two ends both ways. The target can reach its caller's
  ports too. The graph says so on every such edge.
- One bundle, mache, is placed in the gateway's namespace. When this was
  written the emitter chose it by name; §8 makes it a declaration and gives
  the real reason for it. It is why neither HTTP wire in this repository's
  own cluster is held: mache is reached at loopback, and being in the
  gateway's namespace puts it on the network the gateway shares with
  notme-identity.
  *Still so. Since §16 the reason is mache's: it serves only on loopback.*

**What this takes away.** A bundle that reached another over HTTP with no
wire between them no longer can. That is the point, and it is the change an
existing cluster is most likely to notice.

**Checked against running containers.** `task smoke:compose-hold` adds an
HTTP target. Its declared callers get a page. Every other container is
refused three ways: by the target's name, at each address the target's
container has, and through the host's address at the published port, which
fails for the callers as well. The host itself reaches the published port on
loopback. The container the graph names as sharing a caller's namespace gets
the page.

### 7. Amendment (2026-11-19): a connection between two compose bundles is lowered

`compose` became a placement kind (ADR-0070 §2, amendment of the same date),
and a connection ending at a compose bundle was refused by name. It is now
lowered, the way a wire over HTTP is (§6), because it is the same statement:

- The connection gets a network of its two ends, to the target's service
  name and the number of the port the connection names. A wire and a
  connection between one pair of bundles share the one network.
- An env row bound to the connection is set to its address,
  `<scheme>://<target>:<port>` plus the row's `path`, for a protocol with a
  URL form. For one without (a database wire), the row is refused, saying
  where the target is reached, and the network is still attached. *(Since
  2026-12-31 the parser refuses it, and an argument or a row's `value` names
  the host and the port:
  [ADR-0078 §5](0078-needs-are-declared-once-every-placement-provides-them.md).)*
- Its strength is read from the network plan: `capability` when only its two
  ends are on the network, `none` when a container shares the namespace of an
  end. A `minStrength` it does not meet fails the build, naming that
  container. The kind-level check ADR-0070 §3 makes for other placements is
  skipped for this pair, because for compose a strength is a fact about the
  edge and not about the kind.

So an edge of the compose cluster can now be written in the vocabulary every
other placement uses, and can ask for a strength. That is what §4.2 wanted.

Refused, by name:

- A connection declared for any env but `compose` between compose bundles.
  One compose file is written, for one env; without this the row would be
  accepted and lowered by nothing.
- A connection with an end compose does not run: an edge across two
  placements needs a broker that nothing lowers yet.
- A connection to a bundle with no name of its own on any network: the one
  inside the gateway's namespace, and a `perTenant` bundle.
- An env row that takes its value from a secret, on any bundle but the
  gateway's host. Compose has no secret store cloister writes to, and the
  emitter used to write such a row as an empty value. The gateway's host
  takes one from a variable of the environment compose runs in
  ([ADR-0074](0074-the-graph-is-derived-cluster-toml-holds-intent.md) §4,
  amendment of 2026-12-09).

**Not done.** The gateway's own edges are still `[[wires]]`. A wire also names
the binding the gateway's Worker reads, and several rails check wires against
bindings and tenant dispatch, so rewriting them is its own change. A
connection carries TCP to a named port; an edge to a Unix socket is still a
wire.

**Checked against running containers.** `task smoke:compose-hold` adds a
connection that asks for `capability`, with an env row bound to it. The
variable is read inside the container and holds the address; the container
gets a page there; no other container has a route; and the port, declared
`cluster`, is not on the host.

### 8. Amendment (2026-11-20): joining a network namespace is declared

One bundle ran inside the gateway's network namespace under compose, and the
emitter chose it by name: `if (b.name === "mache")`. §6 moved that test into
one function and called it a special case. It is now a declaration:

```toml
[[bundles.placements]]
env = "compose"
kind = "compose"
sharesNetworkOf = "cloister-router"
```

`PlacementSpec.sharesNetworkOf` names the bundle whose network namespace this
one's container joins. The two share loopback: the host reaches the bundle at
`127.0.0.1`, and the bundle is on every network the host is on. `compose`
only.
*Retired by [ADR-0091](0091-a-port-served-on-loopback-alone-is-presented-by-its-placement.md) (2026-12-27): a value is
refused. A port whose program serves on loopback alone says so, and compose
presents it.*

**Why it exists, which §6 got wrong.** §6 said moving mache onto a network
of its own would hold this repository's two HTTP wires, and that only the
address mache listens on stood in the way. That was not the reason. The
gateway's image dials mache at a fixed address, `127.0.0.1:7532`, written in
`config.capnp`. Under compose that is the gateway's own loopback, so mache is
reachable only if it is in the gateway's namespace. Sharing the namespace is
how an image that dials its backends at loopback is run under compose. It is
a property of the image, and the declaration says so.
*Since §14 the image dials only what its placement gives it. What keeps
mache in the gateway's namespace is mache's own listener, which serves only
on loopback (§16).*

**Refused, by name.** `sharesNetworkOf` on a placement that is not `compose`;
naming the bundle itself, a bundle that is not declared, one that is not a
compose service in that env, one that itself joins another's namespace, or
one that runs as a container per tenant; and a per-tenant bundle joining
anything.

**Compatibility.** A cluster with no placement row anywhere is emitted as it
always was (ADR-0070 §2), and that includes mache joining the gateway by
name. Once a cluster declares placements, a bundle named mache is not
special.
*Retired by §16: no bundle joins a namespace by its name, and a cluster this
applied to is refused when it is parsed, with the row to write. ADR-0070 §2's
own rule ended on 2026-12-31.*

**What it does to strength.** Nothing new. A wire that touches the host is
`none`, with the bundle that joins named, as §6 already said. The reason is
now one the operator wrote.

**A rail.** `lint/test/compose-reach.test.mjs` reads the loopback addresses
in `config.capnp` and requires every compose bundle whose `httpPort` is one
of them to join the gateway's namespace. Without it, giving such a bundle a
network of its own is emitted without complaint, and the gateway dials
loopback and finds nothing. *Retired by §14: the image writes no address,
and compose gives `127.0.0.1` only for a target whose edge is `namespace`.*

**Not settled: how the gateway finds its other backends under compose.**
*Settled by §14: compose gives each connection's address on workerd's
command line.* The
image reaches its backends three ways, and they do not all work the same
under compose:

| Backend | How the image reaches it | Under compose |
|---|---|---|
| mache | fixed loopback address | works: it joins the gateway's namespace |
| rosary, the companion | fixed loopback address (`8383`, `8385`) | they are separate containers, and neither declares an HTTP port, so on the code as written the gateway's dial has nowhere to land |
| notme-identity | a network service, to a URL the Worker passes | depends on that URL, which nothing here sets for compose |

The variables compose sets on the gateway from its wires (`MACHE_BUNDLE`,
`COMPANION`) are read by nothing in the Worker. *§13 gives each connection
the name the Worker reads, and binds it in `config.capnp`. workerd still
reads its bindings from there, not compose's variables.* Which of these paths work can
only be learned by starting the real images, which no check here does: they
are not available to CI. Deciding the direction, addresses from the wires or
one namespace for the gateway's backends, should follow that run, not
precede it.

### 9. Amendment (2026-12-01): a wire is a connection whose source sits above its target

§4.2 left open whether to write a wire as a connection. §1 already says the
two are one statement, so there is one primitive: the connection (ADR-0069).
What the word "wire" carried is not a second kind of edge. It is where the two
ends sit.

**The word covers two kinds of edge today.** In `cluster.toml` and every
recipe, each `[[wires]]` row starts in the hypervisor tier, at the gateway
(`cloister-router`) or at `notme-proxy`. Most end at a cluster-tier bundle.
Two, the gateway's to `notme-identity` and to `notme-proxy`, end inside the
hypervisor tier. The one other file that declares wires is
`test/e2e/compose-hold/cluster.toml`, the cluster CI starts to check that what
`cluster graph` says of a wire under compose holds (§5, §6). Its seven wires
join cluster-tier bundles: four end at a unix socket, which a connection cannot
target today, and three at an HTTP port. `[[connections]]` rows are declared in
the test clusters under `test/e2e/` and in `tools/dolt-grpc-demo/`, and in
neither `cluster.toml` nor any recipe.

**So the role is derived, never declared.** A connection whose source sits
above its target is what a wire was:

- a `hypervisor`-tier source and a `cluster`-tier target: the hypervisor
  reaching what it mediates (ADR-0011);
- a bundle and its own instances, such as a run's guest. Nothing declares one
  as an edge end today; when something does, the same rule applies.

Two ends in the same tier make a peer connection, as compose-hold's seven do.
The change that lands this has `cluster graph` show which, from the two `tier`
fields; the graph reads neither today. `tier` stays a build-time fact: the
rails read it, the graph will, and nothing at run time does.

**What a wire declares, as a connection:**

| A wire declares | As a connection |
|---|---|
| `binding`, the name the source reads | An env row on the source bound to the connection, `{ connection = "<name>" }` (ADR-0069 §1). Under workerd it lowers to a service binding of that name (ADR-0070 §4). |
| `transport` (`uds`, `leylineNet`) | Derived from where the two ends run, as every connection's carrier is (ADR-0070 §4, and §2 above). |
| A socket as the target | A port served on a unix socket (below). |

Every connection has an `appProtocol` and may ask for a `minStrength`, so the
gateway's own edges get both, which is what §4.2 wanted.

**A port may be a socket.** A `[[bundles.ports]]` row names a TCP number today.
It may instead name the unix socket the bundle listens on: exactly one of
`port` and `socket`. An external bundle's `ipcSocket` and `httpPort` state the same facts,
a socket listener and a TCP one. To keep one source per listener, each is read
as a port row, unless the bundle already declares a row for the same listener
(the same number, or the same socket), which is then that listener. *(§12 has
each file declare its rows instead, and §22 retires both fields.)* A
connection's `appProtocol` must equal its target port's (ADR-0069 §2), so the
migration declares what each socket speaks; ADR-0030 §A4's `x-<vendor>-*` form
covers a protocol that is not blessed.

**The rails read connections.** Inv 4 (a cluster-tier service binding resolves
to a wire or an external service), Inv 5 (a hypervisor-to-hypervisor binding
appears in `wires[]`), and Inv 7 and Inv 9 (a tenant dispatch binding resolves
to a wire to the tenant's bundle) check the same facts against connections and
the env rows bound to them.

**One path, not two.** The change that lands this rewrites every `[[wires]]`
row: in `cluster.toml`, every recipe and compose-hold's cluster. Compose-hold
keeps checking the same sockets and ports, as connections. The parser then
refuses a `[[wires]]` row, naming the connection to write instead. Two
declarations of one edge would be two places for it to drift.

**Not decided here:**

- Carrying a protocol per request, which is LLO's broker (LLO ADR-0046 D3).
- §8's open question, how the gateway finds its other backends under compose.
  Some of the gateway's wire bindings are read by nothing in the Worker today
  (§8), and rewriting them as connections does not answer it.

### 10. Amendment (2026-12-03): an edge from the cluster tier to the hypervisor tier is upward

§9 names two roles: a wire, whose source sits above its target, and a peer,
whose two ends sit in one tier. It does not name the third case: a
`cluster`-tier source and a `hypervisor`-tier target. Inv 4 allows one, since
it accepts a cluster-tier bundle's service binding when a wire from that bundle
grants it, whatever tier the wire ends in. ADR-0013 describes one: a tool
bundle, which is cluster tier, reaching the vault, which is hypervisor tier. No
committed `cluster.toml`, whether the repository's, a recipe's or a test
cluster's, declares one today.

That edge is `upward`: a bundle reaching what mediates it. `cluster graph` shows
every edge's role, `wire`, `peer` or `upward`, in its text and as `role` in its
JSON (the Graph format, version 1.1). The name says where the two ends sit and
nothing more. It does not say the bundle has no other way out. ADR-0013 says
that of a workerd tool bundle, and each edge's `strength` and `why` say what
holds it.

The graph reads each end's `tier` from the parsed cluster, ranks `hypervisor`
above `cluster`, and refuses a tier it does not rank, rather than guess where
it sits. `cli/test/cluster/graph.test.mjs` derives a role for every pair of
tiers `cluster.capnp` declares, so adding a tier fails that test until this
section gives the new tier a place.

### 11. Amendment (2026-12-03): only compose carries a port served on a unix socket

§9 lets a `[[bundles.ports]]` row name a unix socket in place of a number.
This section says which placements can reach one, and how compose does.

**Only compose carries one.** Compose reaches a socket the way §5 reaches a
wire's. The socket's directory is a volume, mounted into the bundle that binds
it and into each bundle with a connection to the port, and into nothing else.
No other placement can reach one today:

- A microVM is reached through confinement/v1 §6, which presents a guest's TCP
  port (`guestPort`). It has no grant for a socket inside the guest.
- A forwarded kind (`kubernetes`, `knative`, `cloudRun`) runs the bundle as a
  workload of its own, which shares no filesystem with its callers.
- A workerd bundle holds no channel end (ADR-0069 §3).

So `toml-to-cluster` refuses each of these, by name:

- A bundle that exposes a socket port and has any placement other than
  `compose`, in any env, an implicit placement included. A port nothing
  reaches (`expose = "none"`) is a declaration only, allowed on any bundle, as
  it is for a number.
- A connection to a socket port from a bundle not placed `compose` in that env.
- A socket port exposed `edge`. Publishing is of a TCP number on the host's
  loopback (§6), and a socket has none.
- A placement `ports` row that names a socket port. A socket is not dialled on
  a number.
- A port that sets both `port` and `socket`, or neither.
- A socket path compose cannot mount: relative, directly under `/`, or in a
  directory with a character compose's mount line reads as syntax. That is
  §5's rule for `ipcSocket`, now written once (`socketPathProblem`) and read
  for both.
- One socket declared by two ports of one bundle.
- An env row bound to a connection to a socket port that appends a `path`. A
  socket's address is its path.

The microVM lowering keeps its own refusal of a socket port. A cluster that
reaches it unchecked still never presents port 0.

**How compose lowers it.** A connection to a socket port is carried by the
socket's directory, not by a network. The socket plan (`socket-dirs.mjs`)
mounts the directory into the connection's source, and the env row bound to
the connection holds the socket's path, the value a wire to a socket is given.
The emitter holds the connection to its `minStrength` as §5 judges a wire to a
socket. It is `capability` only when every container that mounts the
directory binds that socket, or is handed it by a wire or a connection. Any
other holder makes it `none`, and the refusal names it. A socket port at the
path of the bundle's `ipcSocket` is that listener: one bind, one directory.

A `perTenant` bundle runs one container per tenant. Each binds its socket in
a directory of its own (§5) and learns the path from one variable,
`TENANT_SOCKET`. So a `perTenant` bundle binds one socket. A connection to its
socket port names no tenant, so compose has no single path to hand the
caller, and the emitter refuses it. *§12 replaces this last sentence: a
connection names its tenant by the env row bound to it.*

`cluster graph` says the same: the edge is carried `socket <path>`, with the
strength the emitter holds it to. Compose-hold's cluster declares one, `api`
to `sockstore`. CI checks that `api` connects at the path its env row holds,
and that no other container has the path.

This is what §9's migration needs: each of compose-hold's four wires to a
socket can be written as a connection to a socket port.

**Not decided here:** reaching a socket port from another placement. A
microVM needs confinement/v1 to grant a socket inside the guest, and a
forwarded kind needs a filesystem shared with its callers or a broker. Until
one exists, a bundle that exposes a socket port is placed compose.

### 12. Amendment (2026-12-03): every wire is written as a connection

§9 decided this. This section records what the change that lands it settled
where §9 left a choice, and what the migration found that §9 did not say.

**Every `[[wires]]` row is a connection now**, in `cluster.toml`, the four
recipes and compose-hold's cluster. Each wire became:

- an env row on its source, `{ name = "<binding>", connection = "<name>" }`,
  the connection named for the binding (lowercased, `_` to `-`);
- a connection from the source with one target, for env `compose`;
- a port row on the target for the listener the wire reached: a socket port at
  its `ipcSocket`, or a TCP port at its `httpPort`, exposed `cluster`.

Each cluster was rendered before and after: every value compose hands a
bundle, every mount, published port and network membership is the same. A
network is named `edge-<from>-<to>` where it was `wire-<from>-<to>`
(*`inside.<from>.<to>` since 2026-12-31: [ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md)
§13*).

**A port row is declared, not inferred.** §9 said `ipcSocket` and `httpPort`
would each be read as a port row. They are not: a port row has a name and an
`appProtocol`, and neither field states either, so reading one would mean
guessing both. A connection targets a declared row. A declared row at the
`ipcSocket` path, or the `httpPort` number, is that listener: one bind (*§22
retires both fields*). The
parser's refusal of a wire prints the rows to write, with the socket or number
filled in, and says when the target needs a port row and what it must state.

**Each port says what is spoken on it.** Every HTTP listener is `art.http`,
the companion's included: the gateway sends it capnp in an HTTP body
(ADR-0005). Compose-hold's socket servers write two bytes and close, a
protocol of their own, `x-cloister-hold` (ADR-0030 §A4's private form).

**A connection to a per-tenant bundle names its tenant.** A `perTenant`
bundle with tenants runs one instance per tenant (§5). A connection to it
reaches the one tenant its source names, as the gateway's dispatch does: by
the one env row bound to the connection, which exactly one `tenantDispatch`
row names as its binding (`connectionTenant`). Anything else names no one
tenant, and the edge is unaddressed: no env row bound to the connection,
several, a name no `tenantDispatch` row binds, or one that several rows bind.
Compose then has no one path to hand the source, and `emit-compose` refuses
the cluster, with the reason.

So a source reaches two tenants through two connections, and the parser holds
them to be two edges, not one declared twice. Two `tenantDispatch` rows that
name one tenant of the bundle are refused: the tenant's instance is one
container, and carries one row's `mode` and `matchValue`, so choosing between
the rows would be a guess. Two connections from one source that name no
tenant are refused for that, not as a duplicate edge, since declaring one of
them would not be enough.

A wire whose binding several `tenantDispatch` rows shared was handed the
bundle's declared socket. No tenant's instance binds there (§5), so that
address answered nothing. Such a connection is refused instead.

Compose lowers this for a socket port. Over HTTP a per-tenant target stays
unaddressed, as it was for a wire: each tenant's container answers to its own
name, `<bundle>-<tenant>`, and nothing hands that name to a source yet. *§20
hands it over.*

**The rails read connections.** Inv 4 and Inv 5 grant a Worker's service
binding when the Worker's bundle has an env row of that name bound to a
connection, or when the binding is an external service. Inv 7 resolves a
`tenantDispatch` binding to every bundle a connection bound to an env row of
that name reaches, and every one of them must host the tenant: the rail does
not guess which env row the dispatcher reads. Inv 9 holds a `perTenant` bundle
to be the target of a connection whose env row a `tenantDispatch` row names.
An env row is declared once per bundle, as a wire's binding was once per
source. `cloister inspect` reads a declared binding the same way.

**A workerd bundle holds no connection end** (ADR-0069 §3). A `workerd`-kind
bundle has an entry point and no env rows, so it can be the source of no
connection. No committed cluster declared a wire from one. Inv 4 and Inv 5
grant its service bindings only as external services, and say so.

**The schema keeps the field.** `Cluster.wires @2` and `struct Wire` stay in
`cluster.capnp`, which never renumbers (ADR-0004), and are always empty: the
parser refuses a `[[wires]]` row or key, `cluster-to-toml` refuses a cluster
that carries one, and so does `validateCluster`. The published cluster.toml
schema no longer defines `wires`. *(Since 2026-12-28 Inv 9's rule is the
parser's, and `validateCluster` is gone: [ADR-0025](0025-bidi-toml-pipeline.md),
amended.)*

### 13. Amendment (2026-12-04): one name per connection, bound

§12 made the name a source reads a connection by the env row bound to it.
Under workerd that name is a service binding on the source's Worker
([ADR-0070](0070-placements-and-channel-strength.md) §4). For the gateway,
three files stated the name and nothing compared them: the env row in
`cluster.toml`, the binding in `config.capnp`, and what the Worker reads,
which is an input's `serviceBinding` or a name in `src/`. They disagreed:

| Connection | Env row | Bound in `config.capnp` | Read by the Worker |
|---|---|---|---|
| `mache-bundle` | `MACHE_BUNDLE` | `MACHE_MCP` | `MACHE_MCP` (input `mache`) |
| `rosary-bundle` | `ROSARY_BUNDLE` | `ROSARY_MCP` | `ROSARY_BUNDLE` (input `rosary`, and the bead-create orchestrator's `rsry` mode) |
| `companion` | `COMPANION` | `COMPANION_MCP` | neither: `udsForward` and `leylineNet` read only `COMPANION_URL` |
| `notme` | `NOTME` | `NOTME` | `NOTME` |

**What it did.** Under workerd the rosary backend found no `ROSARY_BUNDLE`
binding and fell back to a `fetch()` of `ROSARY_MCP_URL`. A Worker's
`fetch()` leaves through its `globalOutbound`, the `internet` service, which
allows only public addresses, and workerd refused the loopback dial
(`connect() blocked by restrictPeers()`). Rosary's tools were never listed.

This was run by hand: the gateway built by `task build:local` and served by
the pinned workerd (1.20260511.1) from the config that build emits, changed
only to listen on `127.0.0.1`, to run in dev mode and to keep its storage in
a scratch directory, with a stand-in for rosary at `127.0.0.1:8383`. Before
this change, `tools/list` returned six tools and the stand-in received
nothing. After it, `tools/list` returned seven, `rsry_bead_search` among
them, and the stand-in received `initialize`, `notifications/initialized`
and `tools/list`. The one CI job that runs the gateway with a backend behind
it (`smoke-e2e`) starts it with `wrangler dev`, which reads `wrangler.toml`,
not `config.capnp`.

**The rule.** A Worker reads a connection by one name, and that name is
bound:

- An env row bound to a connection is a service binding of that name on the
  source's Worker, to a service `config.capnp` declares.
- A binding to a peer that is not a bundle has the name an input's
  `serviceBinding` declares (the LLO daemon: `LSP_MCP`). A binding that
  reaches credential material is listed in the bundle's `holdsCredential`
  (`KEK_HELPER`).
- A Worker binds an external service under one name.

So each name moved to the one its reader uses. The mache env row is
`MACHE_MCP`, in `cluster.toml` and three recipes. The rosary binding is
`ROSARY_BUNDLE`, the companion's is `COMPANION`, and `KEK_HELPER` joins
`cloister-router`'s `holdsCredential`. `udsForward` and `leylineNet` dial the
`COMPANION` binding when the Worker has one, and the URL otherwise
(`src/manifest/backends/companion.ts`). `COMPANION_URL` stays for the
Cloudflare path, which declares no external service. `Env` declares
`ROSARY_BUNDLE` and `COMPANION` as `Fetcher`s; the orchestrator read
`ROSARY_BUNDLE` untyped.

*Amended 2026-12-27 ([ADR-0005](0005-internal-wire-leyline-net.md)): the
companion's binding has the name that the backend which goes through it gives
(`companionBinding`), and the gateway's code knows no companion by name. This
repository's cluster declares no such backend, so it no longer declares the
companion, nor the two connections that joined it: the gateway's to it, and
its own to rosary.*

**The rail.** Inv 16 (`lint/bundle-isolation.mjs`) holds the rule for every
Worker, the hypervisor tier included:

- (a) each env row of the Worker's bundle bound to a connection is a service
  binding of that name, to a declared service;
- (b) each service binding to an `external` or `network` service is named in
  `cluster.toml`: by such an env row, by an input's `serviceBinding`, or in
  the bundle's `holdsCredential`;
- (c) no two bindings on a Worker reach one `external` service;
- (d) each input's `serviceBinding` is bound, on some Worker, to an
  `external` service.

(b) narrows Inv 4's carve-out, which granted a binding to an external service
on `config.capnp`'s word alone. That is how `ROSARY_MCP` and `COMPANION_MCP`
sat bound and read by nothing. On the tree before this change the rail
reports seven violations: three unbound env rows, three bindings named
nowhere, and the rosary input's unbound `serviceBinding`. Its tests run it on
the shipped tree and require that it checked at least one name of each kind.

**Names, not addresses.** Inv 16 does not check that a binding reaches its
connection's target, and today several do not:

- `config.capnp` gives rosary and the companion loopback TCP addresses
  (`8383`, `8385`). Under compose each is a container of its own serving a
  unix socket (§8's open row).
- `NOTME` is bound to `notme-bot`, a network service allowed public
  addresses, not to `notme-identity`'s port.
- Compose hands the gateway each connection's address in a variable named
  for the env row (`MACHE_MCP=http://127.0.0.1:7532`,
  `ROSARY_BUNDLE=/run/cloister-uds/rosary/rosary.sock`). workerd reads none
  of them: its bindings come from `config.capnp`.
- The root gateway's `companion` connection is read by nothing: its manifest
  declares no `udsForward` or `leylineNet` backend (the `agent-cluster`
  recipe's did, with no tools; amended 2026-12-23: the manifest check refuses
  a backend that can list no tool, and the recipe reaches rosary through an
  `mcpProxy` backend, ADR-0002). So nothing asks the companion to dial
  rosary's socket, which the `notme-proxy → rosary` connection mounts into it
  for (§5).

Lowering the gateway's connections to its bindings, names and addresses
together, is what ADR-0070 §4 says a workerd placement does with an edge, and
it is the next change. That change can reach a socket port either way:
**workerd dials a unix socket** through an external service whose address is
`unix:<path>`. The run above, repeated with the stand-in listening on a unix
socket and `rosary-mcp`'s address set to `unix:<path>`, listed
`rsry_bead_search`, and the stand-in received the same three requests. A
binding reaches the one socket `config.capnp` declares for it; what the
companion adds is one binding that reaches whichever socket a request names
(`udsForward` sends `X-Cloister-Socket-Path`). Whether the gateway dials a
socket port itself or through the companion, the seam ADR-0005 chose, is
that change's decision, made from the corrected premise. The premise that
workerd cannot reach a unix socket is stated in §5, ADR-0005, ADR-0051,
ADR-0076, `docs/reference/backend-kinds.md`,
`src/manifest/backends/README.md`, the `udsForward` backend's header and
`dev/e2e-smoke.sh`, and ADR-0033 describes the gateway's rosary connection
as passing through the companion. That change corrects each with the reach
it chooses. (Passages that say a Worker's JavaScript cannot open a socket are
about the JavaScript API, which this run did not test.)

**Not checked.** The rail reads this repository's cluster and its
`config.capnp`. A recipe ships no `config.capnp`, so nothing checks a
recipe's names: `multi-tenant-smoke`'s `T_ALICE` and `T_BOB`, which its
`tenantDispatch` rows read, are bound to connections and to no binding.

### 14. Amendment (2026-12-04): the gateway's connections are lowered, names and addresses together

§13 made the names agree and left the addresses as `config.capnp` wrote
them, by hand, for one placement. Under compose that placement was the
wrong one for three of the four connections, and the variables compose
wrote for them were read by nothing. This lowers each connection the way
[ADR-0070](0070-placements-and-channel-strength.md) §4 says a workerd
placement lowers an edge: to a service binding, whose name comes from the
graph and whose address comes from the placement.

**Names come from the graph.** For a bundle that is a Worker in
`config.capnp` (its `workerdServiceName`), each env row bound to a
connection becomes a service binding of the row's name. Its target is where
ADR-0070 §4 puts it. A connection to a bundle that is itself a Worker in the
same workerd binds that Worker, and has no address at all. Any other
connection binds an external service of the row's name. A connection whose
targets are a Worker in one env and another bundle in another is refused: the
image's config is one for every env, so its binding has one target.
`gen/emit-workerd-config.mjs` writes the bindings and services into the
emitted config (`dist/config.capnp`, the one the image ships), from
`cluster.toml`. `config.capnp` declares none of them; it marks where they go.
So the gateway built from a cluster binds that cluster's connections:
`multi-tenant-smoke`'s `T_ALICE` and `T_BOB` are bound in a gateway built
from it, which is what §13 found missing.
*[ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md):
the image's build writes no config now. `cloister cluster generate` writes
the bindings and services, by the same module, into the config it renders
for the cluster directory, `gateway/config.capnp`, which every placement
gives the gateway's host and the image serves.*

What a binding cannot carry is refused by name. A connection is carried by
workerd's `http = ()` only when it speaks HTTP/1.1 (`art.http`,
`art.mcp-jsonrpc`); any other protocol, a `path` on the row, or an address
kept in a secret has nowhere to go. An env row of a Worker's bundle bound to
no connection is refused as well. A Worker reads only the bindings its config
declares, and the gateway's config binds no environment variable, so the row
would be read by nothing. One name read twice on a Worker is refused, as §13
refuses it.

The rule is one module, `cli/lib/cluster/worker-connections.mjs`, which reads
only the declaration. `cli/lib/cluster/workerd-bindings.mjs`, the workerd
driver's, writes it into a config two ways: as text at the markers, for the
emitter, and into the evaluated config, for the rails. A test runs the
emitter on this repository's `config.capnp`, with this repository's cluster
and with `multi-tenant-smoke`'s, and requires the emitted file to evaluate to
the bindings and services the rails read. So the text the image ships and
the model Inv 16 checks cannot disagree, and the emitter keeps no check of
its own over the text.

**Addresses come from the placement**, with workerd's own mechanism: an
external service's address may be left to the command line, as
`--external-addr=<service>=<address>` (workerd's `ExternalServer.address`
documents it as optional for that reason). Compose appends one flag per
connection to the bundle's command, from the edge §7 and §11 already
compute: a socket port is `unix:<path>`, a target inside the gateway's
network namespace is `127.0.0.1:<port>`, a target on a network of its own is
`<bundle>:<port>`, a name compose's DNS answers. A connection bound to a
Worker in the same workerd gets no flag. The variables are no longer
written. Compose's `command:` replaces the image's command, so such a bundle
declares its command in `args`, and the emitter refuses one that does not.
`cloister-router`'s is its image's
(`serve --experimental /usr/share/cloister/dist/config.capnp`), and a test
holds every gateway this repository ships to it.
*ADR-0090: it is `serve --experimental -I/usr/share
/etc/cloister/config.capnp` now (`GATEWAY_ARGS`), and the parser holds every
gateway host's `args` to it.*

**The image dials no address a placement did not give it.** Every external
service in the gateway's config has the address `127.0.0.1:0`. Nothing can
listen on port 0, so a connection no placement wired fails at the dial, and
nothing that shares the gateway's loopback can answer it. That holds the two
peers that are not bundles as well (the LLO daemon as `LSP_MCP`, the key
helper as `KEK_HELPER`), which had loopback TCP addresses; under compose
mache shares that loopback. `task serve:local` is a placement too:
`dev/serve-local.mjs` gives every external service the address its peer
listens at when run on the host by its documented command, and a test holds
its names to the emitted config's, both ways. An image run with no flags
(`task image:run`, `docker run`) starts with every connection unwired, which
is what it had in effect before: nothing answered at the loopback addresses
inside its container.

The Worker's text bindings name no peer either. `config.capnp` declared the
Cloudflare path's URL vars (`MACHE_MCP_URL`, `ROSARY_MCP_URL`,
`LLO_MCP_URL`, `COMPANION_URL`) with host URLs, so the image carried them
too. A backend uses its URL var only when its binding is absent, and the
Worker's own `fetch()` goes through `internet`, which refuses a private
address. So the URLs were dead in the image, and are now declared empty.
On Cloudflare there is no `external` service, and `wrangler.toml`'s URL
vars are the path.

**NOTME is a connection like the others.** It was bound to `notme-bot`, a
`network` service allowed public addresses. Under workerd a `fetch()` of
`https://notme-bot/...` through it failed (`this HttpClient doesn't support
HTTPS`, HTTP 500), so no identity route reached notme outside Cloudflare.
Bound to an external `http` service, the same request reaches
notme-identity's port over plain HTTP, with its Host header
(`notme-bot`) kept. Cloudflare keeps its own binding to the `notme-bot`
Worker (`wrangler.toml`); an RPC entrypoint (`NOTME_JWT`, `NOTME_RECEIPTS`)
still needs a Worker in the same process, so those stay on that path.

**What workerd refuses, by name.** An address flag naming a service the
config does not declare stops workerd before it serves: `Config did not
define any external service named "T_ALICE" to match the override provided
on the command line.` A recipe's compose file run against a gateway built
from another cluster fails that way, which is the truth about that pairing.
Of two flags for one name, the later one wins silently. The emitter writes
one per connection, and a test holds that; `task serve:local -- --external-addr=…`
uses it to move one peer for a run.

**What a run showed.** `dev/test/serve-local.test.mjs` runs the pinned
workerd (1.20260511.1) on a config the emitter writes from a fixture
cluster, against peers the test serves. The binding given `unix:<path>`
reaches the peer on that socket. The binding given an unused socket and
then a loopback port reaches the loopback peer, so the later flag won. The
binding given no flag fails at its dial. A flag naming no service stops
workerd with the message above. By hand, the gateway built by `task
build:local` from this repository, its storage in a scratch directory
(`CLOISTER_DO_PATH`), was run by `dev/serve-local.mjs`, changed only to run
in dev mode, with three flags after `--`: rosary's stand-in on a unix socket,
notme's on another loopback port, and the listener moved off `8787`.
`tools/list` listed
`rsry_bead_search`, and the rosary stand-in received `initialize`,
`notifications/initialized` and `tools/list` over the socket.
`GET /identity/.well-known/jwks.json` answered 200 from notme's stand-in,
which saw the Host header `notme-bot`. mache was not running, and its tools
were absent while the rest answered. A `SIGTERM` to the launcher left no
workerd running.

**The socket seam (§13).** The gateway dials a socket port itself, through
an external service at `unix:<path>`. The companion stays what reaches a
socket a request names (`udsForward` sends `X-Cloister-Socket-Path`) and
what holds the bridge cert. The passages §13 listed say otherwise and carry
a dated correction or are rewritten: §5, ADR-0005, ADR-0033, ADR-0051,
ADR-0076, `docs/reference/backend-kinds.md`,
`src/manifest/backends/README.md`, the `udsForward` backend's header and
`dev/e2e-smoke.sh`.

**The rails.** Inv 16 now reads the config the image ships, `config.capnp`
with the generated bindings added by the same module
(*ADR-0090: the config the render writes, which
`cli/test/cluster/gateway-config.test.mjs` holds to this reading*):

- (a) a binding generated for a connection is declared nowhere by hand: a
  binding or service of its name in `config.capnp` is a second declaration;
- (b), (c), (d) as in §13, over the generated bindings too;
- (e) every external service's address is `127.0.0.1:0`, and no text
  binding of a Worker is an http(s) URL.

The rails, the emitter's test and the launcher's test evaluate a config
through one helper (`lint/lib/workerd-config.mjs`), against the schema of the
workerd this repository depends on, found by Node's resolution. The rail
used to take the first `workerd@*` in pnpm's store, which held an older
workerd beside ours. `lint:binding-parity` counts the generated bindings on
the workerd path. *Since [ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md)
§8 it reads them, with the template's, on the gateway's Worker in the
rendered `gateway/config.capnp`.* The `compose reach` test (§8) is retired: it held a bundle
the gateway dialled at a fixed loopback port to the gateway's namespace, and
the gateway dials no fixed address now. A target is reached at `127.0.0.1`
only when its edge is `namespace`, which is the bundle joining the gateway's
namespace (§8).

**Not done.**

- No CI job runs the gateway's image under compose. The real workerd is run
  on a generated config by a test, with the flags `task serve:local` gives,
  for a socket and a loopback target. A target on a compose network needs
  compose's DNS, which that test does not have.
- `task cluster:dev` runs the gateway through `wrangler dev`, whose bindings
  come from `wrangler.toml`, not from this config. The variables it sets for
  the gateway's connections are read by nothing, and rosary, which it starts
  on a socket, is not reached. Running the gateway there on the emitted
  config, with each connection's address as a flag, is the change that ends
  it.
- mache's arguments bind `127.0.0.1`, so it is reachable only from inside
  the namespace it joins. Nothing declares a bundle's listen address, so
  nothing checks that its edge can reach it.
  *§16: mache's `serve` refuses any other address, so the edge stays
  `none` under compose until mache serves on a unix socket or cloister
  presents its loopback port on one.*
- The LLO daemon has no connection: it is a host process, and under compose
  `LSP_MCP` is unwired.
  *§17: its binding is generated from the llo input now, to
  `cloister.LSP_MCP`, and every placement but a host run still leaves it
  unwired.*
- Every gateway image is tagged `cloister:0.1.0`, whatever cluster it was
  built from. ADR-0083 pins by digest; the tag still says nothing of the
  cluster.
- `wrangler.toml`'s URL vars are not generated. On Cloudflare they are the
  deployment's addresses, which this repository does not declare. The
  committed ones are `task dev`'s host addresses, which
  `dev/serve-local.mjs` states again for `task serve:local`, and nothing
  ties the two. Both are a host run's addresses, and `cluster.toml` declares
  no host env: its targets are for `compose`, where rosary and the
  companion listen on sockets.
  *2026-12-30: a test ties the two (`dev/test/serve-local.test.mjs`). Each URL
  var a backend names has the port `task serve:local` gives that backend's
  peer.*
- Crediting workerd (§4.3) is still not done. A connection between two
  Workers in one workerd is now bound in the process, with no address.
  Crediting it `capability` also needs a check that nothing else reaches the
  target Worker: no socket serves it, and no binding outside a declared
  connection targets it. Neither check is built, and no committed cluster
  has such a connection.
  *[ADR-0089](0089-workerd-is-a-runtime-inside-a-placed-bundle.md) §3
  and §4 decide this: "in the same workerd" is the host a bundle names, not
  the presence of a Worker's name, and the two checks are one rail. It is
  built, as `lint:bundle-isolation` Inv 19, and that ADR's §4 amendment
  says what else the reading needs: the host's command line, which the
  declaration states. The item above this one about the image's tag is what
  still bounds it.*

### 15. Amendment (2026-12-08): every placement gives a Worker's bindings their addresses

§14 gave the gateway's connections their addresses under compose, and only
there. The Kubernetes and Knative lowering (`cluster lower`) and the microVM
plan (`runtime plan`) wrote each connection of a bundle that names a Worker
as an environment variable. workerd gives a Worker only the bindings its
config declares, and the gateway's config binds no variable. So in those
placements every binding that leaves the host kept the image's
`127.0.0.1:0` and failed at its dial. Each placement's test read the
variables it wrote, so nothing reported it.

**One function writes the flags.** `hostFlags`
(`cli/lib/cluster/worker-connections.mjs`, core) takes a host and a function
that gives a connection's address in one placement. It returns one
`--external-addr=<service>=<address>` for each binding of the host's
Workers whose connection leaves the host, and every placement appends them
to the host's `args`:

| Placement | The address it gives |
|---|---|
| compose | the edge's (§14): `unix:<path>` for a socket port, `127.0.0.1:<port>` inside the gateway's namespace, `<bundle>:<port>` on a network |
| Kubernetes, Knative | the DNS name of the Service in front of the target and the port a peer dials there, `<name>.<namespace>.svc.cluster.local:<port>`, with no scheme |
| microVM | the guest-loopback address its connect grant presents, `127.0.0.1:<guestPort>` |
| `task serve:local` | where each peer listens on the host (`dev/serve-local.mjs`) |

A bundle that names a Worker has no variables in any placement now: each of
its env rows is a binding. (Since
[ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md) §5,
2026-12-09, the gateway's host has one kind: a row bound to no connection is
a value of the gateway's configuration, which its config takes from the
host's environment. A row bound to a connection is still a binding.)
`cluster k8s` reads an address in a container's
arguments as it reads one in a variable, so it finds the target of each flag
a lowered host carries, and a test holds that.

**The external service is named for its Worker and its binding.** It was
named by the binding alone. Once a Worker inside a host may leave it
(ADR-0089, "Built"), two Workers of one config may each read a binding of
one name, and one service would give both one address. It is now
`<worker>.<binding>`: the gateway's are `cloister.MACHE_MCP`,
`cloister.ROSARY_BUNDLE`, `cloister.NOTME` and `cloister.COMPANION`. A
binding's name is an identifier, so the generated name holds a dot and an
identifier after it. No service `config.capnp` declares by hand has a dot
(`LSP_MCP`, `KEK_HELPER`, `no-network`), so the two sets cannot meet.
*§17: `LSP_MCP` is generated now, as `cloister.LSP_MCP`, by the same rule,
and no input's binding is generated under a name a connection's has.*
workerd splits a flag at its first `=`. The pinned workerd serves a config
with dotted names and moves each by its flag:
`dev/test/serve-local.test.mjs` and `cli/test/cluster/gateway-config.test.mjs`
run it.

A flag written for the old name stops workerd: `--external-addr=NOTME=…`
names a service the config no longer defines, which workerd refuses before
it serves (§14). `task serve:local -- --external-addr=cloister.NOTME=…` is
the spelling now.

**What the parser refuses, by name,** when `cluster.toml` is read:

- a host whose Worker has a binding that leaves it, and no `args`. Every
  placement's arguments replace the image's command, so the host declares
  it. Compose's emitter refused this (§14); every placement needs it now;
- a Worker with such a binding whose name holds `=`;
- a binding whose external service's name is a Worker's in the same
  workerd: a config names each service once;
- a row of the host's own Worker that is no binding, which §14 refused only
  when a config or a compose file was written.

**`cloister inspect` holds the flags.** With `--env`, a workload that is a
host is held to the addresses on its command line, binding by binding,
under the field `binding` (`InspectReport` 1.8):

- its arguments begin with the bundle's `args`, and its start is compared
  as `command` up to there. Arguments that do not begin with them are
  compared whole, and each binding is `unknown`, since which argument gives
  which address is not read;
- each argument after them gives an address to an external service, in a
  spelling workerd takes (`--external-addr=<s>=<a>`, `--external-addr <s>=<a>`,
  `-e <s>=<a>`, `-e<s>=<a>`). Any other argument there is `contradicted`,
  since a placement appends only addresses;
- each binding is held to the last flag for its service, which is the one
  workerd keeps. It is held as a variable bound to the connection is
  ([ADR-0074](0074-the-graph-is-derived-cluster-toml-holds-intent.md) §4,
  decision 3): a host and port that is the address of the workload, or of
  the Service, its connection reaches in that environment. A binding with
  no flag is `contradicted`: it dials `127.0.0.1:0`;
- a flag for a service no binding declares is `undeclared`: workerd stops
  at it before it serves;
- a variable of a binding's name is `undeclared`, and the reason says that
  a Worker reads none. (Since ADR-0090 §5 it says that workerd gives a
  service binding from its config, not from a variable: the gateway's host
  has variables, its configuration values.)

Arguments the plan withholds leave every binding `unknown`, and are not
read for flags. A finding names the binding, or the service an address is
given to, never the address. A test lowers a host with `cluster lower`,
plans what it wrote, and requires every finding of the host to be
`evidenced`, its command and its binding among them.

**Not done.**

- `inspect --draft` writes a workload's arguments as the plan gives them,
  its address flags included. Which workload is a Worker's host is the
  operator's to declare (`workerdServiceName`), and telling a flag from
  another argument by its text is a reading the draft does not make. A host
  declared from such a draft keeps the flags in its `args`, and each
  placement writes its own after them, so workerd keeps the placement's.
- A Worker inside a host still may not leave it (ADR-0089, "Built"). Its
  binding has a name of its own and `hostFlags` would write its flag, but
  nothing reads the edge as the host's yet: its strength, the host's
  networks under compose, its NetworkPolicy, its grant.
  *Done 2026-12-08: it may, and every placement reads the edge as the
  host's ([ADR-0089](0089-workerd-is-a-runtime-inside-a-placed-bundle.md)
  §4, amended 2026-12-08). The edge is `none` where the host's process is
  not shown to carry it for that Worker alone.*
- No CI job runs a host lowered for Kubernetes, Knative or a microVM. The
  flags are held by tests of what each placement writes, and by the check
  above on a plan of it.

### 16. Amendment (2026-12-08): no bundle joins a namespace by its name, and mache's reason is its own

**What was wrong.** A cluster with no placement row ran mache inside the
gateway's network namespace because of its name (§8, "Compatibility"). Three
recipes (`agent-cluster`, `oss-launch-minimal`, `rosary-dev`) relied on
it: nothing they declared said where mache ran. And the reason §8 gave for
the namespace, that the gateway's image dials mache at loopback, has not been
true since §14: the image dials only what its placement gives it.

**The reason now is mache's.** mache serves only on loopback. Its `serve`
command refuses any other listen address before it starts
(`validateHTTPAddr`, `mache:cmd/serve.go` at the commit `[inputs.mache]`
pins), which it reads the MCP specification to require. A container on a
network of its own is not reached at its loopback, so under compose the
gateway reaches mache only from inside one namespace. A microVM is not
limited this way: confinement/v1 §6
(`leyline-schema-spec/confinement/v1/README.md`, `guestPort`) presents a
served grant at the workload's listener on `127.0.0.1:<guestPort>`, which is
where mache listens.

**What changes.**

- No bundle joins a namespace by its name. `namespaceHosts` reads
  `sharesNetworkOf` and nothing else, in a cluster with placement rows or
  none.
- A cluster the retired rule applied to is refused when it is parsed
  (`assertNoNamespaceByName`): no placement row anywhere, and external
  bundles named `mache` and `cloister-router`. The message gives the row
  that keeps mache where it ran, `sharesNetworkOf = "cloister-router"` on
  its compose placement, and says that without it mache gets a network of
  its own, where it is reached only if it listens on an address that is not
  loopback. Its predicate is the rule's own: the two names, and no placement
  row anywhere.
- The three recipes declare that row, as this repository's cluster did
  already. Declaring a placement ends their legacy reading (ADR-0070 §2), and
  the same bundles run under compose.
- Every connection a cluster this repository ships holds declares
  `minStrength = "capability"`. The compose emitter refuses an edge below its
  floor, so `cluster generate` refuses a change that weakens one, and
  `task lint` runs it (`cluster:emit:check-drift`). A connection that is not
  held declares no floor, and `cluster graph` says why.

**Why a refusal, not a move.** Moving mache onto a network of its own is
right only if mache listens on an address that network reaches, and its
`serve` refuses every such address. Nothing here declares a bundle's listen
address, and reading one from `args` would be reading a program's flags by
their text. A cluster the rule applied to would start, and the gateway's dial
would find nothing. The refusal names the row that keeps it running as it
ran.

**What it does to strength.** Nothing. The gateway's edges to mache and to
notme-identity are `none` under compose, as they were: mache is in the
gateway's namespace, so it is on every network the gateway is on (§6), and
who else reaches mache depends on the address it listens on, which compose
does not constrain. The namespace is now one the operator wrote, and the
reason behind it is mache's.

**Not done: holding those two edges under compose.** mache has to leave the
gateway's namespace, so the gateway needs a way to it that is not mache's
loopback. Either of two would do:

- mache serves on a unix socket. Compose holds a socket in a directory of its
  own (§5), as it holds rosary's, and mache then listens on no network at
  all. A port served on a socket is compose's alone (§11), so in a microVM
  mache keeps its loopback port, and its listen address differs by
  placement: each placement has to give it, which nothing does yet. This is
  mache's change, and the one this ADR prefers: it adds no process, and it
  keeps the posture mache chose. *Since ADR-0078 §5 each placement gives a
  TCP port's address; none gives a socket's path yet.*
- cloister presents mache's loopback port on a socket, as LLO's runner does
  for a guest (confinement/v1 §6, `bind` with `guestPort`): a relay in
  mache's namespace serves a socket in a directory of its own and dials
  `127.0.0.1:<port>`. It is cloister's change alone, and adds a process and
  an image, pinned by digest (ADR-0083), to every bundle that uses it, so it
  needs an ADR of its own.

Either one takes mache off every network of the gateway's, which also holds
the edge to notme-identity. Crediting the namespace edge as it stands is a
third, narrower route: with mache listening on loopback and only the gateway
in its namespace, nothing else reaches it, but the listen address would have
to be declared for the emitter to read it, and the edge to notme-identity
would still not be held. *Since §19 the edge to rosary waits on the same.*

*Done, by the second way ([ADR-0091](0091-a-port-served-on-loopback-alone-is-presented-by-its-placement.md),
2026-12-27): mache's port says that mache serves it on loopback alone
(`loopbackOnly`), and compose runs a relay that presents it, on a TCP port and
not a socket. mache has a network namespace of its own, so the edges to mache, to
rosary and to notme-identity are all `capability`.*

### 17. Amendment (2026-12-09): an input that runs in no bundle is bound by generation too

**What was wrong.** §13 left two bindings to be written by hand in
`config.capnp`: the one an input's `serviceBinding` names, for a peer that
is not a bundle (the LLO daemon, `LSP_MCP`), and one a bundle's
`holdsCredential` lists (`KEK_HELPER`). The second is the gateway's code's:
the vault reads it whatever the cluster declares. The first is a fact of one
cluster. Whether a cluster has an input that runs in no bundle, and which
binding it names, is in its `cluster.toml`, while `config.capnp` is the
template every gateway image is built from. Three recipes (`agent-cluster`,
`multi-tenant-smoke`, `oss-launch-minimal`) declare no `llo` input, so a
gateway built for one of them would bind `LSP_MCP`, and its `cluster.toml`
names that binding nowhere. Inv 16 read only this repository's cluster, so
nothing saw it. Reading each cluster directory's config (ADR-0090 §8) would
refuse it.

**What changes.**

- An input that runs in no bundle (`inputHosts`, ADR-0089 §5) and declares
  a `serviceBinding` is bound the way a connection is (§14). The emitter
  writes an external service named for the host's own Worker and the
  binding (`cloister.LSP_MCP`), at `127.0.0.1:0`, and a service binding of
  the declared name on that Worker, the one that serves the routes the
  input's backend is in. `inputBindings`
  (`cli/lib/cluster/workerd-bindings.mjs`) says which inputs; the emitter
  and Inv 16 read it. Inputs that declare one name share one binding, and
  its comment names each of them.
- Two kinds of input get no binding of their own. One that runs in a bundle
  is reached through a connection to that bundle, whose env row is the
  binding (ADR-0089 §5). One whose `serviceBinding` is already a
  connection's env row on that Worker is bound by the connection.
- `config.capnp` no longer declares `LSP_MCP`. Inv 16 (a) refuses a binding
  or a service of a generated input name declared there, as it refuses a
  connection's. Inv 16 (b) no longer takes an input's `serviceBinding` as
  leave to write a binding by hand: the input's binding is generated, or,
  for an input that runs in a bundle, the connection's is, and the refusal
  says where the input runs. Only `holdsCredential` authorizes a binding
  written by hand.
- `task serve:local` gives the LLO daemon's address to `cloister.LSP_MCP`.
  A flag written for `LSP_MCP` names a service the config no longer
  defines, which workerd refuses before it serves, as §15 says of the old
  names.

**What it does not change.** No placement gives the LLO daemon an address.
It is a host process that no bundle declares, so compose, the Kubernetes and
Knative lowering and the microVM plan leave `cloister.LSP_MCP` at
`127.0.0.1:0`, as they left `LSP_MCP` (§14). The key helper stays in
`config.capnp`, because the code that reads it is in every gateway image; a
cluster whose gateway runs that image lists it in `holdsCredential`, and the
recipes do not yet. Holding them to it is ADR-0090 §8's.

*Amended 2026-12-27:* the LLO daemon runs in a bundle (§21), so `LSP_MCP` is
its connection's binding. What this section decides holds for an input that
runs in none, as canonical-hours does (`CANONICAL_HOURS_MCP`).

*Amended 2026-12-29:* `cloister init`, `cluster generate` and `cluster up` say
which inputs run in no bundle, on standard error (`unplacedInputs`, beside
`inputBindings`). A cluster that declared one started with every bundle up,
served none of that input's tools, and said nothing of it. It is no refusal,
since a run on this host gives such an input its address
(`task serve:local`).

### 18. Amendment (2026-12-10): a request through a connection is addressed to what its host dials

**What was wrong.** A Worker reaches a binding with a request, and workerd
sends that request's URL authority as its `Host`, whatever the Worker sets.
The pinned workerd (1.20260511.1) was run to see it: a `Host` header set on
the `Request` is dropped, and `http://127.0.0.1:7532/x` arrives with
`Host: 127.0.0.1:7532`. The gateway's code wrote a made-up host into each
such URL: `http://upstream` (the `mcpProxy` backend), `https://upstream` (the
`serviceBinding` backend), `http://companion`, `https://notme-bot` (the CA
bundle fetch and the identity route), `https://internal` (rosary's
`bead_create`) and `http://kek-helper` (the key helper). A comment in the
`mcpProxy` backend said a service binding ignores the hostname. It routes by
the binding, not the hostname, and sends the hostname all the same; §14
recorded the identity route's `notme-bot` arriving at notme's stand-in. Tenant
dispatch forwarded the client's URL, so its peer saw the gateway's own host.

A peer that reads `Host` reads a name that is not its own:

- mcp-go, the MCP library mache is built on, answers 403 to a request whose
  `Host` is not a loopback name when it is served on a loopback address, the
  DNS-rebinding defence the MCP specification's security practices ask of a
  local server. mache serves only on loopback (§16), and its main branch
  builds on an mcp-go that does this. The release `cluster.toml` pins
  (0.17.0) builds on an older one, which was not read for it.
- Knative routes a request at its ingress by `Host`, so a request to a
  Knative bundle addressed to `upstream` reaches no revision.

**What changes.**

1. A request through a connection is addressed `http://<authority><path>`,
   where the authority is what the gateway's host dials (RFC 9110 §7.2). For
   an address that is a host and a port, it is the two as a URL writes them:
   the host in lowercase, and the port left out when it is HTTP's own. For a
   unix socket it is `localhost`, the name every resolver keeps for the
   local host (RFC 6761 §6.3). A binding the placement gives no address is
   addressed to `localhost` too: a Worker in the same workerd, a Cloudflare
   service binding, and a binding left at `127.0.0.1:0`.
2. The placement says what each authority is, from the address it gives.
   `hostStart` (`cli/lib/cluster/worker-connections.mjs`) replaces
   `hostFlags`: from the one address a placement gives each binding, it
   writes the `--external-addr` flag, and, for a binding of the gateway's own
   Worker, its authority, in one variable of the host's environment,
   `CLOISTER_AUTHORITIES`, a JSON object from binding name to authority.
   Every placement that starts a Worker's host writes all `hostStart`
   returns. The parser places the gateway's host only on compose, the
   placement that gives it its config (ADR-0090 §4), so compose sets the
   variable, as `{}` when no binding leaves the host. A test starts the
   gateway's host on each placement that list names, so a placement added to
   it sets the variable before it starts the gateway. `task serve:local` sets
   it for every address it gives, the key helper's and one given with
   `task serve:local -- --external-addr=…` among them. `task image:run`
   gives no address, so it sets `{}` (`dev/test/image-run.test.mjs`), and a
   host started by hand sets it as GETTING-STARTED's `docker run` does.
3. The render binds it on the gateway's Worker, taken from the environment,
   beside the three bindings it writes (ADR-0090 §2). The parser refuses an
   env row of that name: the value is the placement's, not the operator's.
4. The workerd entry reads it when it starts, with the template digests
   (ADR-0090 §6), and refuses to start when it is unset, is not a JSON
   object, or holds a value that is not an authority as a URL writes it. The
   Cloudflare entry reads none.
5. Core builds every request through a connection's binding with `addressed`
   (`src/core-env.ts`), the URL of a path at a binding, so no made-up host is
   left. Tenant dispatch sends the client's path and query to its peer's
   authority. The vault's key helper is reached the same way, through the
   port the vault reads its environment by.

**Prior art.** A reverse proxy addresses what it forwards to the upstream it
dials unless told to keep the client's `Host`. nginx's `proxy_pass` sends
`$proxy_host` unless `proxy_set_header Host` says otherwise; Go's
`httputil.ProxyRequest.SetURL` rewrites `Host` to the target's; Envoy's
`auto_host_rewrite` does it for a cluster's hosts. mcp-go's own advice, on
the option that turns its check off, is for a proxy in front of a loopback
server to rewrite `Host` instead. A proxy keeps the client's `Host` when the
upstream serves virtual hosts by the client's name, and no peer the gateway
reaches through a connection does.

**Why not `localhost` everywhere.** It satisfies mcp-go and nothing that
routes by name: a Knative ingress, a service mesh and a server's allow-list
each route or admit by the name that was dialled.

**Why the placement says it.** One rendered config serves every placement of
a cluster directory (ADR-0090), and the address of a binding is the
placement's, so its authority is too. workerd takes an external service's
address on its command line and no text binding there, so the authority
reaches the Worker as a variable its config takes from the environment, as
the gateway's configuration values do (ADR-0090 §5).

**Amended 2026-12-26: the name the gateway's host has on its network.** A
connection may be declared into the gateway too, and its caller then dials the
name the placement gives the gateway's host. The gateway answers to its names
([ADR-0002](0002-edge-router-protocol-agnostic-backends.md), amended the same
day), so the placement says that one: `hostStart` takes it beside the addresses,
and returns it as `CLOISTER_NAMES`, a second variable of the host's environment.
Compose gives the name of the service, by which every container on its networks
finds it. A gateway reached by an address has no such name, as one run on the
operator's machine or in a guest is, and its placement says so with the empty
text. `hostStart` refuses to start the gateway's host for a placement that says
neither. Unlike the authorities, the variable may be unset: a host started by
hand then answers by its address, by `localhost` and by the names its operator
gives it, and its log says which name it was asked by.

**`upstreamHost` retires.** `serviceBindingProxy.upstreamHost` named the
host of the identity route's upstream URL. The route wrote that host as a
literal and never read the field, and it now writes the authority instead.
Both schemas keep the field's ordinal (ADR-0004); the `cluster.toml` parser
and the gateway's declaration reader each refuse a value, and the canonical
`cluster.toml` leaves the key out.

**Not done.**

- `inspect --env` does not read the variable. It reads the workloads a
  forwarded placement runs (Kubernetes, Knative, Cloud Run), and the parser
  places the gateway's host on none of them. A placement that does will
  give inspect the variable to hold to the flags; until then inspect reports
  it as a variable the bundle does not declare.
- A Worker the gateway's host runs for another bundle runs that bundle's
  code, which reads no such variable, so its requests are addressed as that
  code writes them.
- A tenant reads its own authority, not the name the client called. Tenant
  dispatch passes the client's headers on as it did, a `Forwarded`
  (RFC 7239) or `X-Forwarded-Host` the client set among them, and sets none
  of its own, so a tenant that writes an absolute URL from its request has
  no name for the gateway that it can trust. What the gateway vouches for to
  a peer about its caller is the ingress side of ADR-0082's boundary.

### 19. Amendment (2026-12-27): the default cluster runs from the images it pins, and CI runs it

**What was wrong.** Nothing started this repository's cluster from the images
`cluster.lock.toml` pins. The tests of the gateway's tools put a stand-in in
each upstream's place, and `smoke-e2e` runs two upstreams' released binaries by
hand, so neither sees a command an image does not take, or a transport it does
not serve. Started in CI as an operator starts it, the cluster listed none of
rosary's 41 tools. `cluster.toml` gave rosary the command `rsry mcp
--ipc-socket`, which reads one capnp `ToolCall` from a connection and writes one
`ToolResult` (`rosary:src/serve/ipc.rs` at the commit `[inputs.rosary]` pins),
and the gateway sent it HTTP: rosary's log named a message of 1414745937
segments, which is `POST` read as a number. The port's label, `art.http`, said
what the gateway speaks there and not what rosary serves.

**What changes.**

1. rosary runs the command its `server.json` names for its MCP server, `rsry
   serve --transport http`, which serves Streamable HTTP on a TCP port.
   `cluster.toml` declares the port, 8383. It gives rosary the address its
   placement gives that port, in `RSRY_BIND`
   ([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md)
   §5), and the workspace its bead tools read and write (ADR-0078 §3).
   `RSRY_CONFIG` names an empty file, since that command ends when it finds no
   configuration, and rosary's image holds none.
2. The gateway reaches rosary at one number in every placement. A run on this
   host (`task serve:local`) dialled 8383 by an entry of its own, and reads it
   from `cluster.toml` now.
3. The `compose-serves` CI job (`task smoke:compose-serves`) starts this
   repository's cluster in a directory of its own, as an operator does: the
   gateway's image is built from the checkout, `cloister artifacts pull` fetches
   every other by the digest the lock pins, and `cloister cluster up` starts
   them. It holds that:
   - every service the compose file writes runs, and is the container that was
     started once the rest is done;
   - the gateway relays the CA bundle of the cluster's own notme, and refuses a
     call while no authority is pinned;
   - a caller its lease admits is listed exactly the tools the declaration names
     of each upstream a bundle runs, and the gateway's own;
   - a tool of each does its work, on the workspace the cluster is given.

   The last two need an authority whose key the gateway pins, and the job puts
   one of its own in notme's place: notme's makes a new key when it starts
   ([the pod guide](../deployment/cluster-in-a-pod.md#ca-bundle-unavailable-503-from-mcp)).

   *Amended 2026-12-27:* the job does the same with a scaffold of each recipe
   that declares an input, since each runs the images its own lock pins. One
   whose gateway reaches no notme admits no call, so that one is held to
   starting and refusing.

   *Amended 2026-12-27 again:* before an authority is pinned, the job asks for
   what else a caller with no lease is answered: the gateway's health, the MCP
   servers its registry lists, and notme's health. Until then only
   `task cluster:test` asked a running cluster for those, when someone ran it.
   It is gone.

**What it does to strength.** The gateway's edge to rosary was `capability`
under compose, held by the socket's directory (§5). It is a network now (§6).
mache shares the gateway's network namespace (§16), so it is on that network
too, and the edge is `none`, as the edges to mache and to notme-identity are.
Its `minStrength` goes with that. Taking mache out of the namespace, by either
of §16's two ways, holds all three, and is the work that follows
(`cloister-ca2582`).
*Done the same day, by [ADR-0091](0091-a-port-served-on-loopback-alone-is-presented-by-its-placement.md): each of the three
is `capability`, and asks for it.*

**Why not the socket.** What rosary serves there lists no tools
(`wire/cloister.capnp`), so their schemas would be written by hand again, which
[ADR-0006](0006-derived-tool-schemas.md) and
[ADR-0026](0026-tool-composition-model.md) ended. Only compose carries a port on
a socket (§11), so the guest rosary is to become
([ADR-0080](0080-the-host-runs-the-platform-every-bundle-is-a-guest.md)) needs
the TCP port whichever way compose reaches it.

**Not held by it.** The job asks for no tool of an input no bundle runs, since
compose gives those no address (§17). Of rosary's tools it calls the bead ones,
which keep a bead in the repository they are given. Asked once for each of the
41, with the image the lock pins (2026-12-27), 16 answered `backend store not
configured`: they read a store of rosary's own, which rosary takes from a
configuration file alone, and the cluster gives it none. One more asks for a key
of Linear's.

*Amended 2026-12-27:* the job's workspace was open to every user, because the
images of mache and rosary run as a user of their own, and an operator's
directory is its owner's to write. It is its owner's alone now, and each of the
two runs as that owner ([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md)
§3).

### 20. Amendment (2026-12-27): a tenant's instance is reached at its own name

§12 lets a connection name one tenant of a bundle that runs once per tenant.
Compose carried that for a port served on a unix socket. Over HTTP the target
stayed unaddressed: each instance answers to its own name, and nothing handed
that name to a source. Since §14 compose gives a Worker each of its addresses
on workerd's command line, and any other source has its own in an env row, so
the name is handed over as every address is.

**An instance's address is its service's name.** Tenant `alice`'s instance of
`notes` is the service `notes-alice`, reached at `notes-alice:<port>` on a
network that it and its source alone are on, so the edge is `capability` for
§6's reason. Which tenant a connection names, and what makes it name none, is
§12's rule as it was.

**The name is a host's, and is held to one.** A tenant's name is what its
`tenantDispatch` row says, any text. A bundle at an end of a connection is named with
a DNS label ([ADR-0070](0070-placements-and-channel-strength.md)), and an
instance is dialled by the two names together, so `<bundle>-<tenant>` is one
too. One that is not leaves the connection unaddressed, with the reason, and
`cloister cluster generate` refuses it. So is a cluster in which two bundles
would run one name: a bundle called `notes-alice` beside `notes` and its tenant
`alice`.

**An instance dials on a network of its own.** A pair is two processes (§6),
so each instance of a source that runs once per tenant has a network of its own
with what the source reaches. No network has two instances on it, whichever end
of an edge they are.

**Inv 7 takes a bundle that runs once per tenant.** It held a tenant row to a
bundle of the row's own name, which such a bundle never has. An instance is
named for its row by construction (`tenantInstances`), and Inv 9 holds that the
row reaches the bundle, so what is left for Inv 7 to hold is that an input runs
there.

**A program that is started again wants a number.** workerd leaves its unix
socket's file when it ends, and one started over that file stops at once
("Address already in use"; measured on the pinned workerd). An instance's
directory outlives its container, so a tenant whose program is workerd serves a
port on a number.

**What holds it.** `cli/test/cluster/tenant-networks.test.mjs` holds the names,
the networks and the refusals. `task smoke:compose-hold` runs a bundle for two
tenants over HTTP in CI: the caller gets a page from each at the address its env
row holds, and no other container does, the other tenant's among them, by name
or by any address the instance has.

### 21. Amendment (2026-12-27): ley-line-open's daemon runs in a bundle

**What was wrong.** This repository's cluster and the `rosary-dev` recipe
declare ley-line-open as an input, so their gateways declare its daemon's 42
tools, and no placement ran the daemon (§17). Under compose the gateway asked
for them at an address nothing listens at, on every listing, and listed none.

**What changes.** Both clusters declare a bundle, `llo`, whose image is the one
the daemon's `server.json` names, and a connection to it, `llo-bundle`, bound to
the env row `LSP_MCP` of the gateway's host. The bundle bears the input's name,
so the input runs in it (ADR-0089 §5), and its binding is the connection's.

- **It is given the workspace to write** ([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §3). That is the
  tree it parses, and the tree its `propose` writes.
- **Its port is held as rosary's is (§19)**, by a network of its two ends. By
  default the daemon asks its caller for a token. Nothing gives the gateway one,
  so it is started with that check off, and whoever is on its network may call
  it. §13.13 of the [threat model](../security/threat-model.md) says what that
  leaves open.
- **It declares no state.** It keeps what it parsed in a file, and beside it one
  that names the process the first belongs to, and it refuses to start while
  that process runs. In a container it is process 1 each time, so a daemon that
  was killed, and started again in its container, took itself for the old one
  and stopped. A run starts from its image now ([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §8), where
  neither file is. Declared as state, both would be kept.
- **It parses the whole workspace at each start.** [Its
  page](../tenants/llo-mcp.md#run-it) says what that took for this repository.
  The bundle declares no limit, since an engine ends a container that reaches
  its memory limit, and a larger workspace needs more.

**Rejected.**

- *To take its tools out of the two declarations.* An input brings the tools
  its `server.json` names, and a gateway run on its operator's machine serves
  these.
- *To reach it at its unix socket.* It makes the socket for its own user (mode
  0600), and the gateway's container runs as another.

**What holds it.** `task smoke:compose-serves` starts both clusters in CI from
the images they pin. Their gateways list every tool of the daemon's, find a
definition with one and write a file with another. The port is dialled from
every network namespace of the cluster, and the daemon is killed and serves
again.

### 22. Amendment (2026-12-29): a port row alone says where a bundle listens

**What was wrong.** A bundle could say where it listens twice: in a
`[[bundles.ports]]` row, and in `httpPort` or `ipcSocket` of its
`[bundles.external]`. §9 meant to read each field as a row. §12 found that it
can't be: a row has a name, says what is spoken there and who may reach it, and
neither field states any of these. So a connection is to a row, and the fields
stayed beside it.

Every `httpPort` a shipped cluster wrote was the number of one of its bundle's
rows, and no placement opened a port for it. Its readers held it to the row (the
render of the gateway's config, and Inv 19), compared it with what the bundle's
producer declares (Inv 14), wrote a note in the compose file, or ran a Worker
there (`task cluster:dev`). `ipcSocket` alone did one thing: compose mounted the
socket's directory into the bundle that binds it, as it does for a row.

**What changes.** Both fields are retired. The parser refuses a file that writes
one, and says for each bundle which row states the listener already, or that one
is to be declared. `cluster.capnp` keeps them for their ordinals (ADR-0004).

- A bundle that binds a socket no other dials declares a row for it, with
  `expose = "none"`. Its directory is mounted into that bundle alone.
- The compose file has a note for each TCP port it does not publish, where it
  had one for `httpPort`'s.
- Inv 14 holds what a producer's `server.json` says of its bundle, its
  `httpPort` and `ipcSocket` ([ADR-0041](0041-image-publish-contract.md)), to
  the bundle's rows. Those two are the producer's words about its image, and
  stay.
- One error says everything a file writes that it may not. The parser stopped at
  the first retired field, and a file old enough to hold a wire holds these two
  as well, which say what listener the wire reached.

**Rejected.**

- *To take a field that agrees with a row.* It changes nothing when it is right,
  so it is one more line for each file to keep right.
- *To write the row for the operator.* It would guess what is spoken there and
  who may reach it, as §12 says.

**What holds it.** `cli/test/cluster/listeners.test.mjs` holds the refusal, for a
listener a row states, one no row does and a field that names none, and beside a
wire and a misspelt key. `gen/test/cluster-toml-schema.test.mjs` holds that the
published schema offers neither field.

### 23. Amendment (2026-12-31): a Worker's host is started after what it dials

*Since 2027-01-01 the host's workerd looks a name up when it dials it, and
points 1, 2 and 4 of this section are withdrawn (§24).*

**What was wrong.** Compose gives workerd the address of each peer on its
command line (§14), and for a peer on a network the address is a name, which
compose's DNS answers. workerd looks the name up once, as it starts, and dials
the address it found from then on. Once the name had another address, every
request through that binding failed. So did every one of a workerd started
before the name was there, though it was there soon after. (Measured with the
workerd the image pins, 1.20260511.1.)

So the gateway lost a peer in two ways, and had it back only once it was itself
started again. (Measured with Docker 24.0.9 to 29.10.2 and podman 5.7.0.)

- On podman a peer that was made anew had another address, whether its image or
  a variable of it had changed or it had ended. Docker gave the new container
  the old one's address each time it was tried.
- On either, a peer that was not there when the gateway started was never found.
  Compose started the two in no order. And a peer that ended as the cluster
  first started was made anew by the next `cluster up`, which left the gateway
  as it was.

**What changes.**

1. The compose file says what each host of a Worker is started after, in
   `depends_on`: every service that answers to a name its workerd is given. Of a
   port served on loopback alone that is the relay, which has the bundle's name
   ([ADR-0091](0091-a-port-served-on-loopback-alone-is-presented-by-its-placement.md)
   §1). A socket's path is no name, and is waited for by nothing.
2. `cluster up` makes the host anew whenever it makes one of those anew. It does
   so with each container that runs and has something of another's from when it
   was started, its network namespace (ADR-0091 §3) or its address, once the
   other has ended, was started later, or is about to be replaced, by what the
   engine and compose say of each. What has something of the host goes with it
   in turn (`leftBehind`, `cli/lib/cluster/compose-containers.mjs`).
3. An `up` that changes nothing leaves the gateway running. Compose is asked
   what it is about to replace in the environment it is started in, since the
   hash it records is of every value a service is given, the user of a bundle
   given the workspace among them.
4. Hosts whose Workers dial one another by name are refused when the compose
   file is written, with the way round: neither can be started after the other.
   A port of one served on a unix socket (§11) ends that.

**What it costs.** The gateway stops while one of its peers is replaced, and
stays down where compose then cannot start the peer. Every image is resolved,
and compose has read the run's files, before anything stops (ADR-0071). On
Docker the gateway is made anew too, though its peer may have the same address
again: which one it has is known only once compose has started it.

**What is not held yet.**

- A program that is no workerd is started in no order. One that looks a name up
  once and keeps the address loses its peer in the same way: a bundle's name is
  what stays, so a program is to look it up each time it connects.
- Compose run by hand starts the gateway after its peers, and does not start it
  again after one is made anew: `docker compose restart cloister-router` does.
- A Worker's host on Kubernetes, which this repository has none of, looks its
  Services' names up once as well, so its pod is to start after they are
  applied.

**Rejected.**

- *`restart: true` beside `depends_on`.* Compose then starts the gateway again
  when it replaces a peer that has a container, and not when the container was
  removed first, as `cluster up` removes each that has ended (ADR-0078 §8).
- *An address of its own for each peer.* Every network would need a range
  nothing else on the machine uses, and cloister would choose it.
- *A `network` service in the gateway's config.* It dials whatever a request
  names, and the config names none (ADR-0078 §10).
- *`depends_on` for every connection.* Compose refuses a file in which two
  services wait for one another, and two bundles may dial one another.
- *Starting the gateway again once compose has started the rest.* `cluster up`
  runs compose in the foreground until the cluster ends, and is not told when
  the rest has started.

**What holds it.** `cli/test/cluster/emit-compose.test.mjs` holds what each
service is started after, and the refusal, and
`cli/test/cluster/start-order.test.mjs` the order.
`cli/test/cluster/compose-containers.test.mjs` holds what is stopped and why,
and `cli/test/cluster/compose-up.test.mjs` that an `up` which changes nothing
stops nothing. On running containers the `compose-serves` CI job does it with
this repository's cluster, on Docker and on podman: it changes every bundle the
gateway dials in `cluster.toml`, and then kills each container in turn, and
starts the cluster again each time. What was changed or killed is made anew,
with what has something of it and nothing else, and a tool of each answers
through the gateway.

### 24. Amendment (2027-01-01): a Worker's host finds a peer where it is now

**What changed beneath.** §23 rests on a workerd that looks a peer's name up
once, as it starts. A later one looks it up when it makes a connection. Of the
201 releases on npm from the one pinned then to the newest, 1.20261014.1 is the
first that finds a name that came after its own start, and 1.20261013.1 the last
that does not. The image pins 1.20261217.1 since the same day
([ADR-0001](0001-workerd-mcp-gateway.md), amended 2027-01-01).

Both were asked side by side, each call a tenth of a second after the one
before, on an engine's own network (Docker 29.4.2, podman 5.7.0) and on
Kubernetes 1.37.0 and 1.32.2:

| What happened | 1.20260511.1 | 1.20261217.1 |
|---|---|---|
| The peer came 5 s after the host had started | never found, in 20 to 40 s of calls | found by the first call that could reach it |
| The peer was made anew at another address | not found again, in 35 to 55 s of calls | found by the first call that could reach it |
| The same, where the old address was another container's that never answers | each call waited on that one | found by the first call that could reach it |
| The host started while no name server of the cluster answered | never found | found once one answered |

An engine's name server may let its answer be kept: Docker's says ten minutes.
This workerd keeps none past the connection it was for.

**What is decided.**

1. **A Worker's host is started in no order, as every other service is.** The
   compose file says nothing of it in `depends_on`. A call to a peer that is not
   there yet fails at once and says why, and the next one finds it once it is
   there.
2. **`cluster up` leaves the host running while a peer of it is made anew.**
   What is made anew with another is what joined its network namespace, and
   nothing else (ADR-0091 §3, `leftBehind`).
3. **Hosts whose Workers dial one another by name are no longer refused.** There
   is no order to start them in, and none is needed.

So points 1, 2 and 4 of §23 are withdrawn, and so is what they cost: the gateway
no longer stops while one of its peers is replaced, nor stays down where that
peer cannot be started. An `up` that changes nothing still leaves it running.

**What it asks of an image.** A Worker's host that is not the gateway runs the
workerd of an image of its operator's. It has to be 1.20261014.1 or later. One
that runs an older workerd finds a peer only where it was when the host started,
and is started again by hand after the peer.

**What is not held yet.**

- A name with two addresses, the first of which takes no connection and refuses
  none. workerd waits for that one, and does not try the other. (Where the first
  refuses, it does.) No placement gives a name two addresses: a bundle's port
  has one container to answer for it, and on Kubernetes one Service.
- A program that is no workerd, as §23 says of it.

**Rejected.**

- *Keeping the order and the restart for a host of an older workerd.* Nothing
  tells cloister which workerd an image runs, so every host would pay for it,
  the gateway too.
- *Starting the gateway after its peers all the same, so that its first calls do
  not fail.* `depends_on` waits for a container to be started and not for its
  program to answer, so the first calls could fail as before.

**What holds it.** `cli/test/cluster/emit-compose.test.mjs` holds that no
service waits for another, and `cli/test/cluster/compose-containers.test.mjs`
and `cli/test/cluster/compose-up.test.mjs` that `up` leaves the gateway running
whatever becomes of its peers. On running containers the `compose-serves` CI job
does it with this repository's cluster, on Docker and on podman. It changes
every bundle the gateway dials while the gateway runs. Then it kills each
container in turn, starts the gateway again while that one is gone, and starts
the cluster again. What was changed or killed is made anew, with what joined its
network namespace and nothing else. The gateway is left running, and serves each
as it did: a tool of it answers, and notme's CA bundle is relayed.

## Consequences

- The system cloister runs as appears in its own graph. When this was
  written that graph was four edges, all `none`, which was the honest reading
  and was not visible. Since §5 it is five: three sockets held, two HTTP
  targets not, for the reason in §6. Since §16 each held edge declares that
  it must be (`minStrength`), and the reason the other two are not is
  mache's. Since §19 it is three, each over HTTP, and since ADR-0091 each is
  held.
- A reader can no longer take "declared" for "enforced". The command says
  which is which.
- No schema field is added. Until §5 nothing an operator runs changed. §5
  changes which containers mount which socket directory, and renames the
  volume.
- Since §14 a gateway's connections are declared once, in `cluster.toml`.
  Its config names them, its placement addresses them, and its image dials
  nothing else. A cluster whose gateway reads a connection now declares the
  gateway's command in `args`, because compose's command replaces the
  image's.
- Since §15 every placement addresses them, the same way, and every
  placement's arguments replace the image's command. A flag written by
  hand names the service as the config does, `cloister.<binding>`.
- Since §17 an input that runs in no bundle is bound the same way, so
  `config.capnp` declares only the bindings the gateway's code reads
  whatever the cluster (`KEK_HELPER`).
- Since §18 a request through a connection names the authority its host
  dials, which the placement gives with the address, so a peer that routes or
  admits by `Host` reads its own name. The gateway's image no longer starts
  without the variable that carries it, so a host started by hand sets it.
- Since §24 the gateway goes on running while a peer of it is made anew, and
  finds the peer where it is then. (Since §23 it had been made anew too, after
  the peer.)

## Status

| Part | State |
|---|---|
| `cloister cluster graph` | implemented: every edge is a connection (§12) |
| Strength and reason for a wire under compose | implemented, read from every committed compose file by a test |
| Holding a wire to a socket under compose | implemented (§5), checked against running containers in CI |
| Holding a wire to an HTTP target under compose | implemented (§6), checked against running containers in CI |
| Holding this repository's own HTTP wires | implemented (ADR-0091): a relay presents mache's loopback port, so mache is in no namespace but its own, and each of the gateway's three edges is `capability`. Checked against running containers in CI, by the `compose-serves` job |
| This repository's cluster, started from the images it pins | implemented (§19): the `compose-serves` job starts it, and holds what its gateway lists to the declaration |
| Joining a network namespace, declared | retired (ADR-0091 §4): `sharesNetworkOf` (§8) is refused, and each bundle has a namespace of its own. No bundle joins one by its name, and a cluster the name rule applied to is refused when it is parsed (§16) |
| How the gateway finds its other backends under compose | implemented (§14): compose gives each connection's address on workerd's command line, and the gateway's workerd looks a name up when it dials it (§24). Run under compose in CI (§19) |
| How a Worker's host finds the bundles outside it, in every placement | implemented (§15): compose, the Kubernetes and Knative lowering and the microVM plan each give a binding's address on workerd's command line, through one function, and `inspect --env` holds each flag. Not run in a cluster or a microVM in CI |
| One name per gateway connection, bound | implemented (§13): Inv 16 holds every Worker, the hypervisor tier included |
| The gateway's bindings lowered from its connections | implemented (§14): generated from `cluster.toml` into the gateway's config, `gateway/config.capnp` (ADR-0090), with no address in it; Inv 16 reads that config. `task cluster:dev` does not use it yet |
| The binding of an input that runs in no bundle | implemented (§17): generated onto the host's own Worker the same way, and refused when declared by hand. Only a host run (`task serve:local`) gives its address |
| The `Host` a request through a connection carries | implemented (§18): compose and `task serve:local` give the authority with the address, the only placements that start the gateway's host, and the workerd entry refuses to start without it. Run under workerd by the gateway's own tests and `task serve:local`'s, and under compose in CI (§19) |
| Keeping tenant instances out of each other's sockets | implemented (§5), checked against running containers in CI |
| A connection between two compose bundles | implemented (§7), checked against running containers in CI |
| Every wire written as a connection | implemented (§12): the parser refuses a wire and prints the connection to write |
| Every listener written as a port row | implemented (§22): the parser refuses `httpPort` and `ipcSocket`, and says which row states each, or that one is to be declared |
| A connection to a per-tenant bundle names its tenant | implemented under compose, for a socket port (§12) and over HTTP (§20), checked against running containers in CI |
| Every edge shown as a wire, a peer or upward, from its two ends' tiers | implemented (§9, §10) |
| A port served on a unix socket | implemented under compose (§11), checked against running containers in CI; refused for every other placement |
| A strength for workerd | not decided (§4.3); §14 builds the bindings it would rest on, not the check that would credit them |
