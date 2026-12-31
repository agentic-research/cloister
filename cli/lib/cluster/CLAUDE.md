# A cluster, from its declaration to what runs: `cli/lib/cluster/`

What a change to how `cluster.toml` is read, rendered or placed needs, beside
[`cli/CLAUDE.md`](../../CLAUDE.md).

## A rule of every cluster is the parser's

A rule that `cluster.toml` alone decides is held where every cluster is read,
`parseTomlToCluster`, since an operator runs `cloister` and no lint (ADR-0025,
amended 2026-12-28): what a cluster and its bundles are called (`assertNames`,
`cli/lib/cluster/names.mjs`), what a bundle declares of its isolation
(`assertIsolation`, `cli/lib/cluster/isolation.mjs`), that a tenant reaches a
`perTenant` bundle (`assertTenants`), and that an input's `trustedTier` is its
host's tier (`inputHosts`). So a new rule of every cluster goes there, and the
lint holds what the rendered config, the lock or this repository's files say of
one. A bundle declares what it needs, never what it may touch (ADR-0078 §9).

## A field list that mirrors the schema is a bug waiting to happen

`cluster.capnp` is projected to a strict zod schema
(`src/generated/cluster.zod.ts`, every object `.strict()`), and consumers read
the field list from *that* rather than enumerating it. The lock's rows are
declared too (`struct ClusterLock`), a `[[generatedBackends]]` row as
`struct GeneratedBackend`. Every command reads cluster.toml through the parser
(`parseTomlToCluster`), `cluster resolve` and `add` included, which resolve one
way (`resolveDeclaredInputs`). The parser lists no struct's fields and no
union's members: it holds every key to the published cluster.toml schema, and
reads each union and each struct a file leaves out by the capnp one
(`cli/lib/cluster/toml-shape.mjs`).

The writer (`cluster-to-toml.mjs`) still lists fields by hand, which once erased
a typo'd `[inputs.*]` key, so a test holds it to the parser's read for every key
the schema offers (`cli/test/cluster/roundtrip-every-key.test.mjs`).

A default is declared once, in the schema (`= value`). capnp has no required
fields, so `toml-to-cluster`'s check 4z lists those: the one list that is right.

## The gateway's workerd config is a template, in two halves

`config.capnp` is the template (ADR-0090, `cli/lib/cluster/gateway-config.mjs`).
The image's build writes its code's half, `code.capnp`
(`gen/emit-workerd-code.mjs`): the built modules, which go in the one `modules`
list the template marks with `# @cloister:built-modules` (ADR-0017), and the
fields that come with them. `cloister cluster generate` renders the rest for one
cluster directory into `gateway/config.capnp`, which imports the code:

- a connection's binding (`NOTME`, `MACHE_MCP`, …), whose address the placement
  gives on workerd's command line (ADR-0075 §14), and the binding of an input
  that runs in no bundle (`CANONICAL_HOURS_MCP`, §17);
- the no-network Worker (ADR-0013);
- a socket for each port the gateway's host declares (it refuses one written in
  the template);
- the text the declaration names for the actor's public key
  (`[gateway.actor].pubkeyBinding`, ADR-0090 §8), and the secret each vault
  service names for its credential (`credentialBinding`, ADR-0058, amended
  2026-12-29);
- the declaration.

So only a binding the gateway's code reads whatever the cluster is declared in
`config.capnp`: `KEK_HELPER`, and each configuration value
(`INTERLACE_ROOT_PUBKEY`, `RECEIPT_SIGNING_KEY`, …), taken `fromEnvironment`.
The render keeps a value so, and the actor's key and each service's credential,
when the gateway's host declares an env row of its name bound to no connection,
which the placement sets as a variable, and binds the empty text when it
declares none (ADR-0090 §5). The credential's row is a secret. It binds the
vault's key the same way: the variable a literal
`VAULT_KEK_SOURCE = "env://NAME"` of the host's names, which the host declares
as a secret and lists in `holdsCredential` (`keySourceVariable`; ADR-0014,
ADR-0090 §5, amended 2026-12-20). The caller token the vault sends the key
helper, `KEK_HELPER_TOKEN`, is a value of the host's too: declared as a secret
and listed, and the render refuses a key source the helper reads when the host
declares none (ADR-0019, amended 2026-12-23).

Each half records the template's digest, and the gateway refuses to start when
they differ. It also binds `CLOISTER_AUTHORITIES` from the environment: the
authority of each address the placement gives a binding, which every request
through that binding names, since workerd sends a request's URL authority as its
`Host` (`addressed`, `src/core-env.ts`). The placement sets it with the
addresses (`hostStart`), and the gateway refuses to start without it (ADR-0075
§18). Beside it the placement sets `CLOISTER_NAMES`, the name the gateway's host
has on its network, which a declared connection into the gateway dials, or the
empty text where it is reached by an address alone.

## Inputs wire by capability, not by hand

An input declares `provides` / `requires` (studs / anti-studs), each named
`cloister/<name>/v<n>` (ADR-0028), and the matchmaker
(`cli/lib/cluster/capability-matchmaker.mjs`, ADR-0027) resolves them during
`task cluster:toml`. Unsatisfied, ambiguous, self-provided and cyclic
declarations **fail the build** rather than resolving arbitrarily: that
fail-closed property is the symbolic half of ADR-0054. Operator guide:
[`docs/reference/capability-lattice.md`](../../../docs/reference/capability-lattice.md).
No input declares a lattice yet; the gate is wired so the first one is checked.

## A placement runs a bundle's image by digest, through one resolution

`bundleImageSource` (`cli/lib/oci-artifact.mjs`, ADR-0083) decides which image:
the operator's, else a producer's, else the one its inputs name. `pinnedImage`
pins it: a digest the declaration writes, then the lock's pin, then unpinned,
named in the render's header. A reader with cluster.toml and the lock takes the
decision through `decidedImage`: the Kubernetes lowering, `cluster k8s --locked`
and `inspect` do, and the microVM placement reads the deciding lock row through
`lockedPin`. Don't have a placement read `image` directly.

A bare name (no registry, no digest) is a local build: never looked up in any
registry, since Docker would read it as Docker Hub's, and pinned by the
operator's `[[localBuilds]]` row. A reference is read as Docker reads it, as
written, by `parseImageRef` (`imageRefProblem` says why one is refused), and its
digest is sha256: `cli/test/runtime/image-reference.test.mjs` holds the reading
to Docker's (ADR-0083 §2, amended 2026-12-22). Don't split or trim one by hand.

## The lock is read one way

Every command reads `cluster.lock.toml` through `readLock`
(`cli/lib/cluster/lockfile.mjs`). A lock names its format first
(`cloister/lockfile/v2`, and a v1 lock is read as v2), its rows are the ones
`struct ClusterLock` declares, read strictly by the schema generated from it,
and `heldLock` holds them to the rows the lock's writers write, naming a row it
refuses. Every writer writes the lock through `lockText`, and a regeneration
reads the lock it replaces with `previousLock` (ADR-0083, amended 2026-12-22).
Don't parse the lock anywhere else. Pass `writeLockfile` the cluster as the
parser reads it, so declared rows survive: `operatorImages` refuses one read as
TOML alone, whose bundles name no image.

A command that acts on `cluster.toml` too reads the two together, by
`readResolvedCluster` (`cli/lib/cluster/cluster-lock.mjs`), which refuses a lock
another `cluster.toml` resolves to: it compares what the resolver writes of the
declaration, by the functions the resolver writes it with (ADR-0026, amended
2026-12-27). So a test that pairs the two pairs what a resolve would leave.

## What a placement gives a bundle

- **Each bundle has a network namespace of its own** (ADR-0091). A program that
  serves a port on loopback alone, whatever address it is told, says so on the
  port (`loopbackOnly`), and the placement presents it: compose with a relay, a
  container of the gateway's image that serves `relay.capnp`, and a microVM's
  runner by itself. The relay has the port's number, so under compose the
  program is told another (`relayedPorts`, `cli/lib/cluster/connections.mjs`).
  A container that keeps what is another's no more, the namespace of its relay
  or the address its workerd looked up as it started, is stopped by `cluster up`
  (`leftBehind`, `compose-containers.mjs`, ADR-0075 §23).
- **A run starts from its bundle's image and the state its bundle declares**
  (ADR-0078 §8). Compose starts a container that has ended again as it was left,
  so `cluster up` removes each that has, and compose makes a new one
  (`clearLastRun`, `cli/lib/cluster/compose-containers.mjs`). What a bundle
  needs from one run to the next is its `state`, never a file it left behind.
- **What cluster.toml no longer declares does not go on running** (ADR-0071,
  amended 2026-12-30), nor does what another compose than Docker Compose made of
  the file (ADR-0009). Docker Compose leaves both, so `cluster up` and `cluster
  down` remove each such container that carries `cloister.bundle`, and each such
  network (`removeStrays` and `strayNetworks`,
  `cli/lib/cluster/compose-containers.mjs`). What has no such label, or was made
  with `compose run`, is its operator's. `up` does so before it starts compose,
  and has compose read the run's files before that. So a new check that can
  refuse a run goes before the last run is touched. On Kubernetes a bundle runs
  on until its operator deletes it, and `leftovers.sh` lists it, by the labels on
  its policies (`WRITTEN_FOR`, `cli/lib/cluster/k8s-policies.mjs`).
- **A cluster's project under compose is its name** (ADR-0078 §7). Compose reads
  `COMPOSE_PROJECT_NAME` before the name the file gives, so each compose command
  about a cluster begins with `composeArgs` (`cli/lib/cluster/compose-up.mjs`),
  and cloister reads that project's containers.
- **A bundle given the workspace runs as the workspace's owner under compose**
  (ADR-0078 §3, amended 2026-12-27): `cluster up` asks the engine which user of
  a container that is, and refuses by name where none is
  (`cli/lib/cluster/workspace-user.mjs`). So don't let a check of such a bundle
  give it a directory every user may write.
- **A bundle that calls hosts outside the cluster says so** (`outside = "any"`,
  ADR-0078 §10, `cli/lib/cluster/outside.mjs`). One that does not is on internal
  networks alone under compose, its pods may call what its connections reach on
  Kubernetes (`cli/lib/cluster/k8s-policies.mjs`), and the config rendered for
  the gateway names no network service. Give a network whose settings change
  another first word: no compose moves what runs on it to new settings (§13).
- **A container keeps none of root's rights unless its bundle says that its
  program needs root** (`needsRoot = true`, ADR-0078 §11, `privileges.mjs`). So
  hold each container cloister writes to that, as a relay's is. `cluster k8s`
  holds a manifest's to it, and refuses a pod that asks for what is its node's
  (§12, `k8s-privileges.mjs`): give a pod field that does a rule there, and a row
  of `cli/test/fixtures/pod-levels.mjs`. It refuses a token its bundle has no
  declared use for (§14), what is the whole cluster's or lets a program undo
  what holds it (§15, `manifest-scope.mjs`, `manifest-rights.mjs`), and a way in
  to a Knative bundle that its port does not declare (`knative-routes.mjs`).
- **What follows the declaration on Kubernetes is one object a bundle, always
  written** (ADR-0070 §4). `kubectl apply` removes nothing it is no longer given,
  so with an object for each connection, one taken out would go on being admitted.
- **A `perTenant` bundle runs once per tenant** (`perTenant: Bool` on
  BundleSpec, default false; ADR-0034, `cloister-cedcf3`). The compose file runs
  it as one service per tenant (`tenantInstances`); every other placement runs a
  bundle once, so the parser refuses a perTenant bundle placed there, and one
  that no tenant reaches (ADR-0078 §6, amended 2026-12-28). An input that runs
  once per tenant runs in such a bundle: `tenancy.mode` is withheld (ADR-0030
  §A5; [`tenancy-model.md`](../../../docs/reference/tenancy-model.md)).

## What the graph says of an edge, a rail holds

`cloister cluster graph` reads `cluster.toml` alone, so what it says of an edge
inside a host, or out of one, is a function of the declaration: `insideHostHold`
and `leavingHostHold` (`cli/lib/cluster/hosts.mjs`, which say what each part
rests on). `lint:bundle-isolation` holds the rendered config to it, by its Inv
1, 16, 17 and 19. Change one of the two and change the other (ADR-0089 §4).
