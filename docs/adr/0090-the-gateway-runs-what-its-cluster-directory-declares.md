---
title: "ADR-0090: the gateway runs what its cluster directory declares"
status: Accepted (2026-12-09)
date: 2026-12-09
tags: [gateway, workerd, images, placements, cluster-toml, manifest, drivers]
tracking-bead: cloister-ca2582
relates_to:
  - 0004-capnp-manifest.md
  - 0013-slice-grant-enforcement.md
  - 0014-pluggable-kek-source.md
  - 0017-emit-workerd-config-generator.md
  - 0031-cloister-capnp-as-build-artifact.md
  - 0074-the-graph-is-derived-cluster-toml-holds-intent.md
  - 0075-one-graph.md
  - 0078-needs-are-declared-once-every-placement-provides-them.md
  - 0083-every-placement-runs-images-by-digest-resolved-for-you.md
  - 0087-a-page-that-restates-a-declaration-is-rendered-from-it.md
  - 0089-workerd-is-a-runtime-inside-a-placed-bundle.md
---

# ADR-0090: the gateway runs what its cluster directory declares

## Status

Accepted (2026-12-09). It was found while checking each recipe README against
what a scaffold of that recipe runs: a scaffold's `cloister.capnp` is not what
its gateway runs.

It amends [ADR-0004](0004-capnp-manifest.md) (where a gateway's manifest comes
from), [ADR-0017](0017-emit-workerd-config-generator.md) (what the image build
generates), [ADR-0031](0031-cloister-capnp-as-build-artifact.md) (the rendered
form of a gateway's declaration) and
[ADR-0089](0089-workerd-is-a-runtime-inside-a-placed-bundle.md) §4 (what the
graph's statement about an edge inside a host is about). The table at the end
says what is built.

## Context

A cluster directory declares its gateway in `cluster.toml`: its routes and
`[gateway]` block, its connections (the env rows of the bundle that hosts the
gateway's Worker, [ADR-0075](0075-one-graph.md) §14), its port and its state.
`cloister cluster generate` writes `cloister.capnp` and `cluster.compose.yaml`
from it ([ADR-0087](0087-a-page-that-restates-a-declaration-is-rendered-from-it.md)).

### What the image carries

The gateway image carries a declaration of its own, this repository's:

- **The route table is compiled into the code.** `task manifest` evaluates
  this repository's `cloister.capnp` into `src/generated/manifest.ts`, and
  `src/index.ts` instantiates it.
- **The workerd config is written at the image build.**
  `gen/emit-workerd-config.mjs` writes `dist/config.capnp` from `config.capnp`
  and this repository's `cluster.toml`: its connections' bindings and
  external services, its socket on 8787, its state at `/data`, and each
  configuration value (the trust roots, the disclosure HMAC key, the receipt
  key) as `text = ""`.
- **The image's command serves that config:**
  `serve --experimental /usr/share/cloister/dist/config.capnp`. Every
  `cluster.toml` repeats it as the gateway's `args`.

### What that does to a cluster directory

Every cluster directory runs this repository's declaration, not its own:

- **Its routes are not read.** Nothing evaluates its `cloister.capnp`, and no
  placement gives the gateway a file. Each recipe README says what its gateway
  serves; it serves this repository's routes.
- **A connection this repository does not declare stops the gateway.**
  `recipes/multi-tenant-smoke` gives its router
  `--external-addr=cloister.T_ALICE=…`, and the pinned workerd, with the
  config the build writes today, exits 1 before it serves: "Config did not
  define any external service named "cloister.T_ALICE" to match the override
  provided on the command line."
- **A connection this repository declares and the cluster does not** stays at
  the unwired address, `127.0.0.1:0`, and fails on each call.
- **A configuration value cannot be given at all.** workerd's command line
  overrides a socket, an external service's address and a directory
  (`workerd serve --help`), and no binding. The comment above those bindings
  in `config.capnp` says "An operator supplies real values by overriding
  these bindings": no placement can.
- **`recipes/multi-tenant-smoke`'s tenants run the gateway image with no
  args.** Each starts a whole gateway, with this repository's routes, on a
  port no bundle dials, and not the echo its description names.

This repository's root runs into the same thing later. An image runs the
declaration of the commit it was built from: a route added to `cluster.toml`
runs once the image is rebuilt, and an image pinned by digest
([ADR-0083](0083-every-placement-runs-images-by-digest-resolved-for-you.md))
keeps its routes whatever `cluster.toml` says now. That is the staleness
ADR-0087's amendment of 2026-12-09 refused for the compose file.

The graph says so itself. What it says of an edge inside the gateway's host is
a statement "about the config the workerd driver writes from this declaration,
so about an image built from it" (`insideHostHold`,
`cli/lib/cluster/hosts.mjs`). ADR-0089 lists two things as not reached:
"Nothing ties the image a host runs to the declaration its config was written
from", and "The rails read one config, this repository's gateway's."

### Two facts this decision rests on

Both were checked against the pinned workerd (1.20260511.1), with the
gateway's compatibility date and flags.

- A config can take a Worker's code from another capnp file:
  `modules = Code.modules`, `compatibilityDate = Code.compatibilityDate`,
  `compatibilityFlags = Code.compatibilityFlags` and
  `durableObjectNamespaces = Code.durableObjectNamespaces`, after
  `using Code = import "/cloister/code.capnp"`. An absolute import is found
  only through the import path (`-I`); without one workerd reports "Import
  failed". An `embed` in the imported file resolves beside that file. A
  binding to a Durable Object namespace the imported file does not define
  stops workerd at start: "binding "STORE" refers to a Durable Object
  namespace named "Store", but no such Durable Object namespace is defined by
  this Worker".
- A Worker can read its bindings while its module is evaluated
  (`import { env } from "cloudflare:workers"`), and a `json` binding arrives
  parsed. A module that throws then stops workerd before it serves: exit 1,
  with "service main: Uncaught Error: …".

### Prior art

- **workerd itself** is a program and a config. The config says what the
  process serves, and `-I` lets it import files it shares with others.
- **Envoy, nginx and Caddy** ship the proxy in the image, and a deployment
  mounts the configuration it serves.
- **Kubernetes ConfigMaps** put configuration into an unchanged image as
  files. The twelve-factor app separates the build from its config (factor
  III) and keeps the config in environment variables. A route table and a
  service graph are typed structures rather than variables, so here they are
  files, and only plain values are variables (§5).
- **Helm** renders one chart per release against one image: the rendering is
  per deployment, the image is not.
- **Cloudflare** uploads a Worker's script for each deployment and configures
  its bindings for each environment.

## Decision

### 1. The image carries code, and nothing a cluster declares

The gateway image carries the built modules and one capnp file,
`/usr/share/cloister/code.capnp`. It exports, as constants, the fields of the
gateway's Worker that come from its code: its modules, its compatibility date
and flags, and its Durable Object namespaces. The image carries no route
table, no binding, no socket, no state path and no configuration value.

`config.capnp` stays the template of the gateway's Worker, and its code
fields (compatibility date and flags, Durable Object namespaces) stay written
there. The build writes `code.capnp` from them and from the modules wrangler
built: the generator ADR-0017 keeps, since wrangler names wasm modules by
content hash and workerd has no module glob, writes the modules list into
it, as it writes the config's today.

The image's command serves `/etc/cloister/config.capnp`, with
`-I/usr/share`. A placement gives that file (§4). With none there, workerd
exits before it serves.

### 2. `cloister cluster generate` renders what the gateway runs

From `cluster.toml` and `cluster.lock.toml`, into `gateway/` in the cluster
directory:

- **`gateway/gateway.json`, the gateway's declaration.** It is the
  `Cloister.Gateway` value of `manifest/cloister.capnp` in capnp's JSON form:
  metadata, actor, policy, vault proxy services and routes, with the lock's
  generated backends added to the `/mcp` route (the overlay
  `gen/build-manifest.mjs` applies today). It is checked by the function the
  gateway runs at start (§3) before it is written.
- **`gateway/config.capnp`, the workerd config of the gateway's host.** The
  host is the bundle that hosts the gateway's Worker (ADR-0089 §2). The config
  takes the code's fields from the image's `code.capnp`, and writes what the
  cluster declares:
  - the declaration, as a `json` binding: `CLOISTER_GATEWAY`, embedding
    `gateway.json`;
  - each connection's binding and external service (ADR-0075 §14);
  - a socket for each port the host declares, at every address where it is a
    TCP port, as a container's network reaches it there
    ([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md)
    §5); a run on the operator's own machine gives it that machine's loopback;
  - its state at `/data`
    ([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §4);
  - the no-network Worker ([ADR-0013](0013-slice-grant-enforcement.md));
  - the bindings the code reads, from `config.capnp`, which stays the
    template, with the configuration values of §5.

Both files are written only when their content changes. `generate --check`
compares them, and `cluster up` refuses a stale one, as it does a stale
compose file (ADR-0087's amendment of 2026-12-09). So does whatever else starts
a gateway from them (§4, amended 2026-12-31).

### 3. The gateway reads its declaration when it starts, and refuses a bad one

The gateway's code takes its declaration through one function, given the
parsed JSON. The function:

1. applies the gateway's own tool schemas, injecting each one the declaration
   leaves empty and refusing one that differs (today's `overlayToolSchemas`,
   which is the code's, not the cluster's);
2. checks the declaration against the schema's generated zod
   (`GatewaySchema`, `src/generated/cloister.zod.ts`) and runs the checks
   `instantiate` and `gen/build-manifest.mjs` both run today, as one function
   that `cluster generate` also runs;
3. builds the router.

It runs while the module is evaluated, so a missing or bad declaration stops
workerd before it serves.

There are two entries, one for each way a placement gives the declaration:

- **The workerd entry** (`src/index.ts`, the image's code) reads it from the
  `CLOISTER_GATEWAY` binding.
- **The Cloudflare entry** (`src/cloudflare.ts`, `main` in `wrangler.toml`)
  imports this repository's `gateway/gateway.json`. Cloudflare builds the
  Worker from this repository for each deployment, so its declaration is
  part of that build. There is no image shared between clusters to keep it
  out of, and `wrangler.toml` stays a file people write.

### 4. Each placement gives the host its `gateway/` directory

Read-only, at `/etc/cloister`:

- **compose:** a bind mount of the cluster directory's `gateway/`.
- **Kubernetes and Knative lowering:** a ConfigMap rendered from `gateway/`,
  mounted there. *(Since 2027-01-01 on Kubernetes, rendered from `cluster.toml`:
  the second amendment of that date.)*
- **microVM:** when the gateway runs as a guest (ADR-0089; its exit is the
  `executionModeRationale` in `cluster.toml`), its root file system carries
  the directory. Not before.
- **Cloudflare:** §3's entry.

The gateway host's args become
`serve --experimental -I/usr/share /etc/cloister/config.capnp`, and the
parser refuses a gateway host whose args name another config file.
`hostStartProblem` reads `-I<dir>` (`--import-path=<dir>`) as opening
nothing: it says where the config's imports resolve, and opens no listener
and reaches no service.

**Amended 2026-12-31: what starts a gateway asks first.** A gateway serves what
`gateway/` held when it started, and an edit to `cluster.toml` reaches that
directory when `cloister cluster generate` runs. `cluster up` compared the two
(§2). Nothing else that starts a gateway from a cluster directory did, so after
an edit that was not generated a run (`cloister run`) took its harness and its
skills from `cluster.toml`, and its gateway served what the last `generate` had
written.

Whatever starts a gateway from a cluster directory starts the one its
`cluster.toml` declares now, or starts nothing and names the command that writes
it.

- **What is compared is what is served.** workerd serves
  `gateway/config.capnp`, which embeds the declaration, so `cluster up` and
  `task serve:local` compare both files (`gatewayDrift`,
  `cli/lib/cluster/generate.mjs`). wrangler bundles `gateway/gateway.json` and
  no other file of the directory, so `cloister run`, `cloister dev serve`,
  `task cluster:dev`, the cold-start bench and the smoke test compare that one
  (`declarationDrift`). Both render with the code `generate` writes with, and an
  edit that changes nothing the gateway serves is not refused.
- **It is asked before anything is made or started.** A run asks before its
  authority issues a certificate, and its dry run asks too.
- **A launcher does not generate.** `generate` also rewrites `cluster.toml` in
  canonical form, which drops its comments, and starting a gateway is no reason
  to rewrite the operator's file
  ([ADR-0087](0087-a-page-that-restates-a-declaration-is-rendered-from-it.md),
  "`cluster up` starts only what cluster.toml renders"). This repository's own
  file is canonical, which `task lint` holds, so its `task cluster:up`,
  `task cluster:dev` and `task image:run` generate first.
- **A deploy to Cloudflare is not asked.** `wrangler deploy` is run by hand, and
  bundles the `gateway/gateway.json` that is there. In this repository
  `cluster:toml:check-drift` holds the committed file to `cluster.toml`. A check
  in `wrangler.toml`'s own `[build]` command would run in the image's build as
  well, which reads no declaration (§1).

A test of each launcher edits a `cluster.toml` and generates nothing, and one
holds the three tasks to generating first; row P.8 of the
[threat model](../security/threat-model.md) lists them. No test runs the smoke
test's script, whose check calls the same function.

**Amended 2027-01-01: a gateway that runs follows its declaration.** The gateway
reads `gateway/` once, as it starts. The amendment above holds what a gateway is
started with, and says nothing of one that runs. Compose compares the settings
of a container, and not the files it mounts. So after a route was added to
`cluster.toml` and generated, `cluster up` left the gateway running, and it
answered the new route with a 404 until its container was started again by hand
(seen on Docker 29.4.2 and podman 5.7.0).

Whatever starts the gateway records one digest, of both files of `gateway/`,
where the gateway's platform makes the gateway anew once that changes.

- **Under compose it is a label of the gateway's container,**
  `cloister.gateway.digest`. `cluster up` writes it into the file it gives
  compose for the run, beside the digest of the image
  ([ADR-0083](0083-every-placement-runs-images-by-digest-resolved-for-you.md)
  §4). Compose makes a container anew once a label of its service has changed,
  and `up` says why.
- **The digest is of what was just rendered,** to which the two files have been
  held (`servedDigest`). An edit that changes nothing the gateway serves, a
  comment in `cluster.toml` or another bundle's limit, leaves the gateway
  running.
- **It is not in `cluster.compose.yaml`.** There it would change with each edit
  of a route, so that two branches that each edit one would conflict. A compose
  that is started by hand gives no container any label of `up`'s.

Rejected:

- *workerd's `--watch`,* by which it reads its files again once they change.
  Then `cloister cluster generate` would change a gateway that runs, before `up`
  has started what the same edit declares and given the gateway its address. It
  was tried on 1.20261217.1. A request that is on its way as the files change is
  cut. Where the new config does not parse, the process goes on and serves
  nothing. The help of 1.20260511.1 says of it: "Useful for development, but not
  recommended in production."
- *Comparing the time of each file with the container's.* A checkout or a copy
  gives a file another time and the same text.

Row P.10 of the [threat model](../security/threat-model.md) says what holds it.

**Amended 2027-01-01, a second time: the gateway on Kubernetes.** The gateway's
bundle may be placed `kubernetes`. The gateway keeps state, which a bundle is
given there since the same day
([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §4)
and on Knative is not, so a gateway placed `knative` is refused.

`cloister cluster k8s` renders what the gateway serves from `cluster.toml` as it
is now. It reads no file of `gateway/`, so none can be out of date there.

- **One ConfigMap holds both files,** `cloister-gateway`. Like the rest of what
  follows the declaration it is written whole each time, and keeps its name
  ([ADR-0070](0070-placements-and-channel-strength.md) §4). It holds no secret:
  the config names a variable, and its value is the pod's (§5). It is applied
  after the Namespace and right before the file with the gateway's workload, so
  the pod that an edit starts finds the new files. A manifest with both of those
  in one file is refused, and told to keep the Namespace in another.
- **`cluster lower` writes the mount,** the whole of that ConfigMap at
  `/etc/cloister`. `cluster k8s` holds a manifest that exists to it. It refuses
  one whose gateway has something else there, one that holds the ConfigMap
  itself, and one that has a Pod or a ReplicaSet run the gateway, which keeps
  the pod it has once its template has changed.
- **The copy of the manifest says what the gateway serves.** A Deployment makes
  its pod anew once its template has changed, and not once a ConfigMap has. So
  `cluster k8s` writes the digest of the amendment above into the template, in
  the copy that is applied, as annotation `cloister.art/gateway-digest`. Nothing
  else of any manifest is changed on its way to the cluster (ADR-0070 §2). Where
  the metadata of the pods comes by an alias or a merge, there is no one place
  for it, and the manifest is refused with what to write.
- **One apply follows an edit.** It brings the new files and a new pod, by
  whatever tool it is made, and `kubectl diff` shows both before it. An edit
  that changes nothing the gateway serves changes neither.
- **A program of the gateway's own bundle does not change them.** A Role that
  would let it change or delete a ConfigMap there is refused, as one that lets a
  program change what holds it is (ADR-0078 §15).

It was tried with the gateway's own image on kind, on Kubernetes 1.37.0 and
1.32.2, which answered alike. Each of 34 edits was followed by one new pod,
whose first answer was by the new file: twenty by `kubectl apply`, six by turns
with `--server-side`, and four each where a StatefulSet and a DaemonSet run the
gateway. A Deployment was away for one to two seconds at each. An apply of what
is there already left the pod. After its node was started again, the same pod
answered 24 seconds later, and reached its tenant 8 seconds after that.

Nothing in the gateway compares the files it reads with the annotation.
`kubectl rollout undo` shows where the two come apart: it brings an earlier
template back and no earlier ConfigMap, so the pod served what was applied last
under the digest of what was applied before. The next apply mends that. To go
back, undo the edit in `cluster.toml`, and apply it.

Rejected:

- *Adding the annotation after the apply,* by a server-side apply of that one
  field, so that each manifest is copied as it is. It worked once. The cluster
  refused each later one, as a Deployment with no selector and no containers.
- *`kubectl rollout restart` in `apply.sh`.* Whoever applies the directories
  with another tool would get no new pod, and `kubectl diff` would not show one.
- *A ConfigMap named by its digest.* Each edit would leave one behind:
  `kubectl apply` removes nothing that it is no longer given.
- *An annotation for the operator to write.* Each edit of a route would have its
  manifest refused until they had copied the digest into it.
- *workerd's `--watch`,* as above. The kubelet changed the files of a mounted
  ConfigMap about a minute after the apply.

Row P.10 of the threat model says what holds this too.

### 5. A configuration value is the host's environment

A text binding the code reads (`INTERLACE_ROOT_PUBKEY`, `RECEIPT_SIGNING_KEY`
and the others `config.capnp` declares as `text = ""`) is bound
`fromEnvironment` of the same name when the host declares an env row of that
name, and to the empty text when it declares none. workerd binds an unset
variable to `null`, and the slice that builds this makes the code read `null`
as it reads `""`:
absent, with a test for each such binding. Every placement already gives a
bundle's env rows to its process, and a secret's name per environment
([ADR-0074](0074-the-graph-is-derived-cluster-toml-holds-intent.md) §4), so
a value reaches the gateway the way it reaches any bundle. `lint:no-dev-mode`
keeps refusing `CLOISTER_MODE` and `DEV_*` there, as it does now.

**As built (2026-12-09).** Building it settled how the template says which
bindings these are, and found that not every placement gives a secret:

- The template writes each one `( name = "X", fromEnvironment = "X" )`, in
  the built Worker's bindings: seven, from `VAULT_KEK_SOURCE` to
  `RECEIPT_EPOCH`. The render keeps it when the gateway's host declares an
  env row named X bound to no connection, and rewrites it to `text = ""`
  when the host declares none, so the gateway reads no variable
  `cluster.toml` does not declare. It refuses a value row the template takes
  no binding for, a binding whose variable is not its own name, and a
  `fromEnvironment` anywhere else in the template.
- The parser accepts a row bound to no connection on the gateway's host
  alone. Any other Worker reads only what its workerd config declares, and no
  other config is rendered, so nothing would read the row.
- The `*_URL` bindings stay `text = ""`. An address is a connection's, which
  the placement gives on workerd's command line
  ([ADR-0075](0075-one-graph.md) §14), and Inv 16 refuses an http(s) URL in
  a text binding. Taken from the environment, an address would pass around
  both.
- A secret does not reach every placement, as this section assumed. The
  microVM plan refuses one, since the vault is the only credential path into
  a guest. Compose refused one too, as it does for any other bundle, and a
  compose overlay cannot give the gateway the value: its config reads only
  what its host declares. So under compose a value was a literal or absent.
  Compose now writes a secret row of the gateway's host as
  `NAME=${VARIABLE:?…}`, and takes the value from a variable of the
  environment it runs in, which the compose file names and does not hold
  ([ADR-0074](0074-the-graph-is-derived-cluster-toml-holds-intent.md) §4,
  amendment of 2026-12-09). The Kubernetes lowering writes a secret as a
  `secretKeyRef`, but it cannot place the gateway's host yet (§4).
- Two launchers run the gateway outside a placement. `task serve:local`
  starts workerd with what a placement writes for the host and nothing
  else of the shell's (since 2026-12-10, ADR-0013): each literal the host
  declares, and a secret from the variable compose reads it from, in the
  shell, without which it stops as compose does
  ([ADR-0074](0074-the-graph-is-derived-cluster-toml-holds-intent.md) §4,
  amendment of 2026-12-19). Until then it read the shell's variable of the
  row's name, so only a secret named as its row was read from one variable
  by both.
  `task cluster:dev` gives `wrangler dev` each literal as `--var`, and
  refuses a `CLUSTER_DEV_<NAME>` for a name `cluster.toml` gives the router.
  It gives no secret: `wrangler dev` reads one from `.dev.vars`
  *(amended 2026-12-22, [ADR-0042](0042-turnkey-harness-dev-run.md): from
  `.env.local`, the one file the launcher names it)*.
- Each value the code reads has a test that `null` reads as unset, beside its
  empty case. `kekSourceSpec` (`src/vault-store.ts`) is now the one reading
  of `VAULT_KEK_SOURCE`, for the pin and the key alike.

**Four more values (2026-12-09).** `VAULT_KEK_TENANT_SCOPED`,
`RECEIPT_ACTOR_FP`, `BEAD_STORAGE_BACKEND` and `ALLOWED_ORIGINS` were read in
`src/` and declared on neither path, and `lint:binding-parity` skipped a name
declared nowhere. Under workerd nothing could set them. The template now
takes each `fromEnvironment`, with a test that `null` reads as unset;
`kekTenantScoped` (`src/vault-store.ts`) is the one reading of the vault's
flag. None is a secret, so `wrangler.toml` declares each empty in `[vars]`,
where a deployment writes its value. A deployment that set one as a
Cloudflare secret moves it there, since a deploy replaces a remote secret
with the var of its name: wrangler's own deploy check says so, and it runs
only when wrangler is interactive or given `--strict`. The rail now refuses a
name read in `src/` that neither path declares, except dev mode's
(`CLOISTER_MODE` and `DEV_*`, as `lint:no-dev-mode` reads them), which only a
dev run supplies.

**One more value (2026-12-26).** `ALLOWED_HOSTS` names the hosts the gateway is
reached by beyond the ones it knows itself
([ADR-0002](0002-edge-router-protocol-agnostic-backends.md), amended the same
day). It is not a secret, and it is declared as the four above are: taken
`fromEnvironment` by the template, and empty in `wrangler.toml`'s `[vars]`. The
render binds a second variable the placement sets, `CLOISTER_NAMES`, beside
`CLOISTER_AUTHORITIES` ([ADR-0075](0075-one-graph.md) §18), and the parser
refuses an env row of its name as it does of the first's.

**Amended 2026-12-20: the vault's key.** The vault reads its key from where
`VAULT_KEK_SOURCE` says ([ADR-0014](0014-pluggable-kek-source.md)): for
`env://NAME`, the variable `NAME`, and for the other schemes, the key helper
bound as `KEK_HELPER`. Under workerd it could read neither. The render kept a
value row only where the template or the declaration takes its name, and
neither takes `NAME`, which a deployment chooses, so a row of that name was
refused as a value no binding reads, and the spec named a binding no config
held. Only `task serve:local` gives `KEK_HELPER` an address. Under compose,
and wherever the image runs, the vault had no key source it could read.

The render binds `NAME` on the gateway's Worker, `( name = "NAME",
fromEnvironment = "NAME" )`, when the host declares `VAULT_KEK_SOURCE` as the
literal `env://NAME`, read as the vault reads it, trimmed
(`keySourceVariable`, `cli/lib/cluster/gateway-config.mjs`). The host
declares `NAME` as a secret, which each placement gives as it gives any
secret of the host's (compose from its environment, `task serve:local` from
the shell). The render refuses a name the vault refuses or no env row can
have, a name the config binds as something else (the template, the render
itself, a connection, an input, or the text the declaration names), a host
that declares no row of that name, and a row of it written as a literal,
which would put the key in `cluster.toml` and in what is rendered from it. A
key source declared as a secret names its variable in no file, nor does one
of the helper's schemes, so the render binds none for them; the refusal of a
secret row nothing takes says how to name it as the key.

`lint:binding-parity` holds the binding on the workerd path as the variable
the host's key source names (§8, amended 2026-12-20), Inv 2 requires the host
to list it in `holdsCredential`, and `dev/test/serve-local.test.mjs` runs
workerd on a config rendered for such a host, with the vault's own code
bundled from this checkout: the key the shell holds reaches the vault, and
the render reads each of a list of key sources as the vault does. The
helper's schemes still reach no helper under compose or the image.

**Amended 2026-12-29: a secret is given as one.** Two of the values the code
reads by name are secrets: the key the gateway signs receipts with, and the
caller token the vault sends the key helper. `SECRET_BINDINGS`
(`src/core-env.ts`) names them, and each path takes them from its store of
secrets alone.

- On Cloudflare, `wrangler.toml` declared `RECEIPT_SIGNING_KEY` empty in
  `[vars]`, as it declares each setting, and a deploy replaces a remote secret
  with the var of its name. So a key given with `wrangler secret put` was
  replaced by the empty text at the next deploy. A secret has no entry there
  now, and `lint:binding-parity` refuses one. The guides told a deployment to
  give every value with `wrangler secret put`. They tell the two apart: a
  setting is written in `[vars]`, or given as `wrangler deploy --var`.
- Under workerd, the render refused the caller token written as a literal in
  `cluster.toml`, and took the signing key as one. It refuses both, since what
  a literal says is in `cluster.toml` and in each file rendered from it.

### 6. A config rendered for other code is refused at start

The config takes the code's Durable Object namespaces from the image, and
workerd refuses a binding to one the image does not define. The bindings the
code reads come from the template the config was rendered with. So the
rendered config binds two digests of `config.capnp`:

- `CLOISTER_TEMPLATE_RENDERED`, written by `cluster generate`, of the
  template it rendered with;
- `CLOISTER_TEMPLATE_BUILT`, the image's, exported by `code.capnp`, of the
  template the code was built with.

The gateway compares them at start and refuses to start when they differ,
naming `cloister cluster generate` from the checkout the image was built
from. This guards against an accident, not an attacker: whoever writes the
config already decides what the gateway runs.

### 7. `cloister.capnp` retires

`gateway/gateway.json` is the rendered form of the gateway's declaration. A
second rendering that nothing runs is what this ADR found, so `cloister.capnp`
is no longer written into a cluster directory. `task manifest`,
`gen/build-manifest.mjs` and `src/generated/manifest.ts` retire with it.

The schema stays `manifest/cloister.capnp`, as ADR-0004 decided, and its
generated zod checks the JSON (§3). `cloister:zod:check-drift` holds the zod
to the schema, as it does now. `lint:recipes` and `lint:tenant-docs` read
`gateway.json`, and `lint:tenant-docs` no longer needs a capnp compiler to do
it.

### 8. The rails read what runs

`lint:bundle-isolation`, which evaluates `config.capnp` today, and
`lint:no-dev-mode` read each cluster directory's `gateway/config.capnp`:
this repository's root's and each recipe's. They evaluate it with a
`code.capnp` written from the template as the build writes it, without the
built modules, which no rail reads. Its Durable Object namespaces are the
template's, so Inv 12 reads what the image defines. What the graph says of
an edge inside the gateway's host is then about the config the gateway runs,
and `insideHostHold`'s "about an image built from it" retires.

**Amended 2026-12-09: the code's reads are read by type.**
`lint:binding-parity` took the names the code reads from its text, by a
pattern for `env.X` over `src/`. It counted a name written in a comment, did
not read `vault/src/`, and saw no read spelled any other way, as one made
after a cast had erased the environment's type. Fourteen places erased it.
Three Durable Objects passed theirs to the base class, which types it by
Cloudflare's `Env`, an empty interface; the vault read it back through casts,
one of them to a map it gave its key source. Ten times a backend or route
read the binding its declaration names through `env as unknown as
Record<…>`, and once a route read `TRUST_STORE`, a fixed name, through a cast
to a type of its own. So the rail held only what the code happened to spell
`env.X`.

It now reads the code with TypeScript's checker (`lint/lib/env-reads.mjs`). A
read is a property access, a literal element access or a destructuring of a
property `CoreEnv` or `Env` declares, also through a type made of their
properties (`Pick`, `Partial`), and it has the kind of value the property's
type is: a text, a Durable Object namespace, or a service (a value that
answers `fetch`). Each path must declare the name as that kind: under workerd
a `text` or `fromEnvironment`, a `durableObjectNamespace` or a `service`
binding; in `wrangler.toml` a `[vars]` string, a `[durable_objects]` binding
or a `[[services]]` entry. A read whose type is none of these is held only
through a declared asymmetry, which names the one path that declares it.

A value of either type that reaches a type that does not keep their
properties (a cast, an argument, a return, an assignment typed otherwise) is
refused, except in `bindingNamed` (`src/core-env.ts`). That is the one reader
of a binding whose name the code computes: a backend's binding or URL var,
the actor's public key, a tenant's binding, the variable an `env://` key spec
names. `bindingText` and `bindingEndpoint` narrow what it returns. A name the
code knows is read as a property, so the rail holds it. The disclosure route
read its two keys, and the `udsForward` backend the companion's URL, through
names written in the code, which the pattern saw only where a comment spelled
`env.COMPANION_URL`; they are read by property now. The root key is read
through `rootPublicKey`, in the CA-bundle source `lint:lease-gate-source`
names as its reader, and the disclosure key joins `lint:trust-env-locality`'s
list. The Durable Objects are typed by `Env`, and the
vault's key source takes a port of two readers: the text a spec names, and
the helper the vault reads as `KEK_HELPER`, by name, so the rail sees that
read.

A declared asymmetry holds only while the code reads its name and one path
declares it, as the kind it is read as, and one that stops holding is
refused. `MACHE_MCP` and `LSP_MCP` left the list: the code reads them only by
the names the declaration gives.

**Amended 2026-12-09, a second time: a name the declaration gives is held
on each path that binds it.** The names the code reads through
`bindingNamed` are the declaration's: a backend's binding or URL var, the
actor's public key, a tenant's binding. Other rails held some of them on the
workerd path (Inv 16 (d) binds every input's `serviceBinding`, and Inv 7
holds a tenant's binding to a connection), and nothing held a backend's
`urlBinding` to `wrangler.toml`, or any such name to the kind its reader
takes.

Each field of the declaration's types (`src/manifest/types.ts`) that holds
one is typed `BindingName<K, P>` (`src/core-env.ts`): `K` is the kind its
reader takes, and `P` the deployment paths that bind it. A backend's
`urlBinding` is Cloudflare's alone, since a workerd config holds no URL
(Inv 16 (e), ADR-0075 §14), and its `serviceBinding` is workerd's alone,
since Cloudflare has no external services; every other field is both
paths'. To TypeScript the type is `string`, so the checker keeps no name
from coming from anywhere else, and `lint/lib/env-reads.mjs` reads where
each one moves instead. A value given to a parameter of that type is a field
of it, or a parameter of it of a declared function, method or constructor,
whose callers are read the same way, and it names only kinds the parameter
reads. No code sets such a field, so only the declaration the gateway reads
gives one.

`lint:binding-parity` reads each cluster directory's declaration,
`gateway/gateway.json`, as the gateway's type, and holds each name it gives
on each path its field's type names, as its kind: this repository's root on
both paths, and each recipe on workerd, where its `cluster.toml` renders a
config (a recipe ships no `wrangler.toml`). A field the declaration leaves
out names nothing a path can bind, so it is refused on those paths, unless
its type admits leaving it out (`| ""`). The actor's public key is one: the
routes that read it publish no key without it, as they do when its value is
empty, and two recipes declare none of those routes.

It found one gap. canonical-hours' backend named no service binding, so
under workerd it reached nothing, while the template declared its URL var
empty for the old rule. The input declares `serviceBinding =
"CANONICAL_HOURS_MCP"` now, bound by generation as the LLO daemon's is
(ADR-0075 §17), and a host run gives its address. The template no longer
declares the three URL vars only a backend names (`LLO_MCP_URL`,
`MACHE_MCP_URL`, `CANONICAL_HOURS_MCP_URL`), and `Env` no longer lists them:
the code reads none of them by name.

The variable an `env://` key spec names is a configuration value's choice.
It is written `ConfiguredName`, and admitted only in the files
`CONFIGURED_READS` lists, the vault's key source, which refuses to derive a
key from an unset one.

**Amended 2026-12-09, a third time: each binding a path declares is read
or named for that path.** The template declared the actor's public key for
every gateway, as the configuration value `INTERLACE_MASTER_PUBKEY`, though
the declaration gives that binding's name (`[gateway.actor].pubkeyBinding`).
A declaration that gave another name was read through a binding no config
held, and in the two recipes whose declarations give none, nothing read the
template's.

The template no longer declares it. `cloister cluster generate` binds each
text the declaration names for the workerd path, today the actor's public
key alone, on the gateway's Worker, as it binds a configuration value (§5):
taken `fromEnvironment` of its name when the gateway's host declares an env
row of that name, and the empty text when it declares none. The render reads
the declaration its config embeds to do so. It refuses a name the config
binds as something else (a binding the render writes, the binding of a
connection or of an input, or a binding of another kind in the template),
and one a Worker cannot read as `env.<name>`. A name the template binds as a
text is bound once, by the template. A row of the host's that neither the
template nor the declaration takes is refused, as before.

An `httpProxy` route reaches its upstream through a URL var, which a workerd
config does not hold (§5), so under workerd the route reached nothing. Its
`urlBinding` is typed as Cloudflare's alone now, and the render refuses the
route where it renders a config: under workerd a `serviceBindingProxy`
reaches a peer ([ADR-0075](0075-one-graph.md) §14).

`lint:binding-parity` refuses a binding a path declares that no code reads by
name and the cluster directory's declaration names in no field whose type
names that path (`unreadBindingViolations`). A backend's URL var declared
under workerd is one: the declaration names it for Cloudflare alone. Each
binding on the root's two paths, and on each recipe's workerd path, is read
or named.

**Amended 2026-12-20.** One binding the workerd path declares is read by a
name no file of the code holds: the variable the gateway host's key source
names, which the render binds (§5, amended 2026-12-20) and the vault reads
by the name the spec gives (`ConfiguredName`). The rail reads each cluster
directory's `cluster.toml` for it (`keyVariables`) and holds it as that, a
text, on workerd alone. On Cloudflare the key is a secret, which no file
holds, so a `[vars]` entry of its name is still refused.

**Amended 2026-12-21.** A value given to a parameter of type `BindingName`
may also be a `readonly` field that its class's constructor sets once, from
one of the constructor's own parameters: a parameter property written out.
Node strips a file's types and does no more, so the TypeScript the CLI runs
writes no parameter property (`erasableSyntaxOnly`), and `HttpProxyRoute`
holds its `urlBinding` so. The rail reads such a field as the parameter it
holds, whose callers are read where they call. A field with an initializer,
one the constructor sets twice or from anything but its parameter, and one
that is not `readonly` are refused, as before.

**Amended 2026-12-21, a second time: a Durable Object binding binds one
class.** The rail held a Durable Object binding to its kind on each path, a
namespace, and not to the class it binds. A path names that class by the
name the module it runs exports it under: `class_name` in `wrangler.toml`,
whose `main` is that module, and on workerd `className`, a class of the
gateway's Worker's first module, which the image's build bundles from
`src/index.ts` (`WORKER_ENTRY`, `cli/lib/cluster/gateway-config.mjs`, which
the build reads too). `Env` types two bindings by their class,
`DurableObjectNamespace<TrustStore>` and `<CredentialVault>`. The code's
stubs are typed by that class, and `lint:vault-id-source` reads a namespace
of another class than the vault's as no way to the vault. Nothing held either
path to that type, or the two paths to each other.

`lint:binding-parity` follows each path's name through its module's exports,
re-exports included, to the class's declaration (`exportedClass`,
`lint/lib/env-reads.mjs`). Two names are one class only where they reach one
declaration, and a module that exports one class under another's name is
read as the class it exports. Where the code's type writes a class, each path
that declares the binding binds that class, in every cluster directory, and a
type that writes no one class (a union, an interface) is refused. Where it
writes none, or no code reads the binding by name (a `durableObject`
backend's, which the declaration names), a binding every path of a directory
declares binds one class on all of them (`namespaceClassViolations`). A class
the rail compares and cannot follow is refused: one of another Worker
(`script_name`, `serviceName`), a name its module exports no class under, and
one whose module the rail cannot name (a scope with no `main`, or a gateway
Worker whose first module is not the one the build writes). An
`[env.*]` scope binds through its own `main`, or the top's, as wrangler reads
it. The four bindings each bind one class on the root's two paths, and the
two typed ones their class on each recipe's workerd path.

**Amended 2026-12-27: the render holds each service the declaration names.**
The rail holds the cluster directories this repository ships, and no operator's.
A declaration that named a service its cluster gives the gateway no binding for
was rendered, `cloister cluster generate` ended with 0, and no request for that
peer reached one. So the render refuses it: a name misspelled, a connection or
an env row left out, or a backend that gives a URL's name alone, which a workerd
config does not hold (§5). The refusal names the route, the tenant or the
backend, the input that brings it where one does, and what the cluster does
give. A binding the template writes is not one a peer may be named by:
`KEK_HELPER` is the vault's.

`declaredServiceNames` (`cli/lib/cluster/gateway-config.mjs`) lists the names by
the fields that hold them, since the CLI ships with no TypeScript checker.
`cli/test/cluster/gateway-config.test.mjs` holds that list to the one the rail
reads by type, over a declaration of every kind and each one shipped here.

**Amended 2026-12-29: a name the declaration gives may be a secret's.** A
service of the vault's names the binding that holds its credential
(`credentialBinding`, [ADR-0058](0058-vault-credential-source.md), amended the
same day). The field is typed `BindingName<"secret">`, and the rail holds each
name it gives as it holds a secret the code names (§5): bound as a text in the
config the gateway's host serves, and written in no `wrangler.toml`. The render
binds it from the environment when the host declares an env row of it, and as
the empty text when the host declares none, and it refuses a row that writes
the value as a literal. A text the declaration names may be one the template
binds too. A secret is a binding of its own, since the vault sends what it
holds to an upstream: a name that a binding of the template's, a generated
one, the vault's key or the actor's public key has is refused, and the refusal
says which.

## Not decided here

- **A Worker that a host runs for another bundle** has no code in any image
  yet (ADR-0089, "What the built parts do not reach yet"). When something
  builds it, its modules are constants of the image that carries it, as the
  gateway's are here.
- **A second host whose config `cluster generate` renders.** One host runs the
  gateway's Worker, and `configHost` refuses a config whose Workers two hosts
  claim. A second workerd host would need a directory of its own.

## Consequences

- A cluster directory's gateway runs its own routes, connections and values.
  A scaffold runs what its `cluster.toml` says, and a recipe README can be
  checked against it.
- A route change is `cloister cluster generate` and a restart, not an image
  build. One image serves every cluster, and ADR-0083's digest pins code
  only.
- A cluster directory carries `gateway/` and no `cloister.capnp`.
- The gateway checks its declaration at start, where the build checked it
  before. A bad one still stops it before it serves.
- `-I/usr/share` joins the gateway host's command line, and the parser reads
  it.
- `recipes/multi-tenant-smoke`'s tenants name the gateway image and host no
  Worker, so with §1 they stop at start, as its router stops today. Its
  tenants need code of their own; the recipe changes with the change that
  holds recipe READMEs to what a scaffold runs.

## Alternatives considered

1. **An image per cluster directory.** A route edit becomes an image build,
   every scaffold needs a builder, and an image digest would pin code and
   declaration at once, so ADR-0083's pin could not say which changed.
2. **Read a mounted route table on the first request** (a `disk` service).
   A Worker does no I/O while its module is evaluated, so a bad table would
   be found by the first caller, after the gateway reported it was up. A
   binding is read at start (§3).
3. **workerd's `inherit`**: the image defines the Worker, and the cluster's
   config derives one from it. A derived Worker may only override bindings
   its base declares ("Each binding listed in the derived worker must match
   the name and type of some binding in the inherited worker",
   `workerd.capnp`), and a cluster's connections are its own. A derived
   Worker also gets its own Durable Object namespace, so the gateway's state
   would move.
4. **Evaluate `cloister.capnp` at render with `capnp eval`.** `cloister`
   runs from a checkout with no capnp compiler. The schema's generated zod
   checks the same shape.
5. **The declaration as a JSON var on Cloudflare too**, one entry instead of
   two. It would put a generated route table into `wrangler.toml`, which
   people write, to serve a build that already has the file.

## Built

| Part | State |
|---|---|
| §2 `gateway/gateway.json`, §3 the one function, §7 `cloister.capnp` retires | built (slice 1). `cloister cluster generate` writes `gateway/gateway.json` after `readGatewayDeclaration` (`src/manifest/declaration.ts`) reads it, and `--check` compares it. `lint:recipes` reads each recipe's `gateway.json` through the same function. `lint:tenant-docs` reads the routes from `cluster.toml` through its parser, the routes `cloister.capnp` carried: `gateway.json` adds the lock's generated backends, which it did not check before (since 2026-12-27 it reads those too, from the lock). Slice 1 kept one entry, which imported this repository's `gateway.json` on both platforms; slice 2 split it |
| §1 the image carries code, §2 `gateway/config.capnp`, §3's two entries, §4 compose, §6 | built (slice 2). The build writes `code.capnp` beside the modules wrangler bundles (`gen/emit-workerd-code.mjs`, through `codeCapnp` in `cli/lib/cluster/gateway-config.mjs`), and the image recipe installs the three under `/usr/share/cloister`. `gen/test/emit-workerd-code.test.mjs` runs the recipe's stage step and serves this repository's `gateway/` with what it installs, by the image's command. Since 2026-12-27 CI builds the image itself too, and runs it (the jobs `compose-serves` and, since 2027-01-01, `lowered-gateway`). That command is `GATEWAY_ARGS` (`cli/lib/cluster/gateway-host.mjs`), which `apko.yaml` and every gateway host's `args` are held to. `cloister cluster generate` renders `gateway/config.capnp` (`renderGatewayConfig`) for a cluster that runs the gateway's Worker in a bundle, and `--check`, `recipes:check` and `cluster up` compare it as they compare the compose file, and since 2026-12-31 so does whatever else has workerd serve it (§4). Since 2027-01-01 `cluster up` also makes a gateway that runs anew once what it serves has changed (§4). The workerd entry, `src/index.ts`, reads the declaration from `CLOISTER_GATEWAY` once the two digests agree (`renderedDeclaration`, `src/gateway.ts`); the Cloudflare entry, `src/cloudflare.ts`, imports `gateway/gateway.json`. The compose lowering mounts `gateway/` read-only at `/etc/cloister`, and so does `task image:run`; `task serve:local` serves `gateway/config.capnp` from the checkout, with the code `task build:local` builds. The parser refuses a gateway host that its placements do not give the directory (`assertGatewayHost`), and `hostStartProblem` reads `-I<dir>` only joined to its flag. `lint:binding-parity` counted the three bindings the render writes as declared on the workerd path alone, until it read the rendered config (§8). `recipes/multi-tenant-smoke`'s tenants stop at start, as Consequences says |
| §4 Kubernetes | built (2027-01-01, the second amendment of that date). `cluster k8s` writes the ConfigMap and the annotation from what `cluster.toml` renders (`servedGateway`, `cli/lib/cluster/generate.mjs`), `cluster lower` writes the mount, and a manifest is held to it (`cli/lib/cluster/manifest-gateway.mjs`). CI's `lowered-gateway` job places this repository's own gateway on a kind cluster, and takes a route out under it |
| §4 Knative | not built. Knative is not given the state that the gateway's host declares ([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §4), so the parser refuses the placement |
| §4 microVM | not built. It waits on the gateway running as a guest; until then the parser refuses a microVM placement of the gateway's host |
| §5 configuration values | built (slice 3). Under compose a secret of the gateway's host is taken from compose's environment (ADR-0074 §4, amendment of 2026-12-09), and a microVM refuses one (§5, "As built"). `renderGatewayConfig` keeps a binding the template takes `fromEnvironment` when the gateway's host declares the value (`gatewayValueRows`, `cli/lib/cluster/hosts.mjs`) and binds it to the empty text otherwise. Since §8's third amendment the actor's public key is not one of them: the render binds the text the declaration names for it the same way. Every placement sets the host's value rows through `placedEnvRows`: compose writes a literal, `task cluster:dev` passes one as `--var`, and `task serve:local` gives one to workerd with nothing else of the shell's environment, and a secret from the variable compose reads it from (ADR-0074 §4, amendment of 2026-12-19). `gen/test/emit-workerd-code.test.mjs` runs the image's workerd on three configs: a declared value it is given is read, a declared value its process lacks reads as unset, and the committed config, which declares none, reads none whatever the process has. Since 2026-12-20 the render binds the variable a literal `env://` key source of the host's names, a secret of the host's (§5, amended 2026-12-20), and `dev/test/serve-local.test.mjs` reads a key through it with the vault's own code |
| §8 the rails read what runs | built. `lint:bundle-isolation` reads, for this repository's root and each recipe, the `gateway/config.capnp` its `cluster.toml` renders, evaluated with a `code.capnp` written from the template (`evalGatewayConfig`), and joins its Workers to the bundle that runs the gateway. It reads the template only for what a person writes there: Inv 16 (a), and Inv 19's names of a Worker the host runs for another bundle. A finding on the rendered file says whether the template declares what it found or the file is not what `cluster.toml` renders, and when the file is missing the rail runs the render to say why. A cluster directory whose gateway runs in no bundle renders no config, so no Worker is read for it, and an edge inside a host is refused there. `lint:no-dev-mode` reads each rendered config, and `lint:binding-parity` reads the gateway's Worker's bindings in the root's for the workerd path, in place of a pattern over the template and a model of the render. Since the amendment of 2026-12-09 it reads what the code reads by type, with each read's kind, which each path must declare (`lint/lib/env-reads.mjs`), and refuses a value of `CoreEnv` or `Env` that loses their properties anywhere but `bindingNamed`. Since its second amendment it holds each name a cluster directory's declaration gives on each path that binds it, as its kind, and refuses a name that reaches a reader from anywhere but the declaration. Since its third it refuses a binding a path declares that no code reads and the declaration names for no field of that path (`unreadBindingViolations`), and the render refuses an `httpProxy` route. The render writes the sockets, one for each port the host declares, and refuses one written in the template, which it would replace. `insideHostHold` and `leavingHostHold` name the config `cloister cluster generate` renders, and read an edge inside, or out of, any other host as `none`, since nothing renders or reads that host's config ([ADR-0089](0089-workerd-is-a-runtime-inside-a-placed-bundle.md) §4, "only a rendered config holds an edge"). Since its amendment of 2026-12-21, a second time, `lint:binding-parity` holds each Durable Object binding to one class, followed through the module each path runs to its declaration, and to the class the code's type writes where it writes one (`namespaceClassViolations`) |
| The notes in ADR-0004, ADR-0017, ADR-0031 and ADR-0089 | written with this ADR |
