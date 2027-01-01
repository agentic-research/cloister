# Getting started with cloister

This is the hands-on path: install, run, smoke-test, wire upstreams, install
the Claude Code plugin, verify the full chain. About 5–10 minutes if you
already have node + pnpm; longer if you also need to spin up `ley-line-open`
or `notme`.

For the *why* and *how it's shaped*, read [README.md](README.md) →
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) →
[ADR-0001](docs/adr/0001-workerd-mcp-gateway.md) →
[ADR-0002](docs/adr/0002-edge-router-protocol-agnostic-backends.md).

## 1. Prerequisites

| Tool       | Why                                              |
| ---------- | ------------------------------------------------ |
| `node`     | a release `engines.node` in `package.json` admits, which `pnpm install` holds you to. Runs the worker bundle (via wrangler) and the CC plugin's hook script |
| `pnpm`     | package manager. `package.json` pins the version, and any pnpm 10 or newer switches to it by itself |
| `task 3.55+` | optional, runs Taskfile.yml entries. An older Task refuses the Taskfile and says why |

Optional, only needed if you want the relevant backends working:

| Tool                          | Enables                                                   |
| ----------------------------- | --------------------------------------------------------- |
| `ley-line-open` daemon        | `lsp_*` + `reparse` / `enrich` / `status` MCP tools       |
| `notme` worker                | `/identity/*` proxy (JWT, passkeys, agent certs)          |
| `rosary` MCP HTTP             | `rsry_*` orchestration, bead, and dispatch tools           |
| `workerd` binary              | running directly without wrangler / Cloudflare account    |
| `libkrunfw` (macOS arm64, `brew install libkrunfw`) | the guest kernel for the microVM tier (path D) |

## 2. Install + bootstrap

```sh
git clone https://github.com/agentic-research/cloister
cd cloister
pnpm install
task dev:bootstrap    # generates .env.local with DEV_VAULT_KEK (gitignored)
```

The bootstrap step is one-time and idempotent: it adds to `.env.local` only
what the file does not set, and changes nothing it sets. It writes a per-user
dev KEK to `.env.local` per [ADR-0014 v2](docs/adr/0014-pluggable-kek-source.md);
without the file `task dev` will refuse to start (the vault seals what it
stores under the key `VAULT_KEK_SOURCE` names — no plaintext fallback in
committed config). The file stays out of git.

Run the test suite to confirm everything compiles:

```sh
task lint            # the gate: tsc, the worker tests, every rail and their tests (minutes)
task verify          # lint + the stub-companion smoke + the Rust audit (slower, CI gate)
```

The tests read nothing of `.env.local`, or of the shell's variables:
`vitest.config.ts` gives the Worker they run every binding it reads, its own
`KEK_HELPER` stub among them ([config sources](docs/reference/config-sources.md#the-worker-tests-task-test)).
So you can run `task lint` without bootstrap; only `task dev` /
`task serve:local` need it.

`lint` is the inner-loop gate. It needs `capnp` on PATH: the wire codec is
held to the capnp CLI there, in both directions. `verify` adds:
- `smoke:leyline-stub` — production codec ↔ real HTTP socket ↔ stub-companion (spawns Node)

Without `task` you can run four parts of the gate, and not the rails,
which Task runs:

```sh
pnpm exec tsc --noEmit                        # the code
pnpm exec tsc --noEmit -p test/tsconfig.json  # the worker tests, with the code they test
pnpm exec vitest run                    # the worker tests, in workerd
node bin/cloister.mjs dev test --dir .  # every Node test: the CLI, the rails' own, the generators'
```

## 3. Run a coding tool inside cloister

This is probably why you are here, so it comes before the server details.

```sh
task install     # puts `cloister` on your PATH (~/.local/bin)
cloister run --harness claude-code --repo /abs/path/to/your/repo
```

The tool can read and write the repos you name. Everything else — your other
repos, your SSH keys, your cloud credentials, the network — is refused by the
operating system, not by asking the tool nicely. Anything the tool starts is
covered by the same rules, so a script that shells out to Python that shells out
to `curl` still cannot reach the network.

Look before you leap:

```sh
cloister run --harness claude-code --repo /abs/path/to/repo --dry-run
```

That prints exactly what will be reachable and starts nothing.

One thing to know up front: **this needs an API key, not a Claude subscription.**
A subscription signs in through the macOS keychain, and the sandbox blocks
keychain access on purpose — so the tool would just report "not logged in".

```sh
export ANTHROPIC_API_KEY=sk-ant-…
```

Full walkthrough, including what is still rough: [docs/RUNNING.md](docs/RUNNING.md).

## 4. Run cloister locally

Three equivalent paths — same code, different launcher.

Each serves what [`cluster.toml`](cluster.toml) declares, from the files
`task cluster:toml` writes into `gateway/`. After an edit that changes what is
served, `task dev` and `task serve:local` start nothing until that task has run,
and say so. `task cluster:dev` and `task image:run` run it first
([ADR-0090 §4](docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)).

### Path A — `wrangler dev` (hot reload, easiest, single process)

```sh
task dev             # → http://localhost:8787
```

### Path B — `workerd serve` (no Cloudflare account, matches the apko image)

```sh
task build:local     # the image's code → dist/cloister/ (index.js, wasm, code.capnp)
task serve:local     # workerd serve gateway/config.capnp, given each peer's address
```

**What Path B serves:** the same two halves the image does
([ADR-0090](docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)).
`task build:local` builds the gateway's code, which no cluster changes, as the
image recipe builds it. `gateway/config.capnp` is the cluster's half, which
`task cluster:toml` renders from `cluster.toml`; it imports the code, which
`task serve:local` finds under `dist/` as the image finds it under
`/usr/share`. The gateway compares the template its config was rendered from
with the one its code was built from when it starts, and refuses a mismatch:
after an edit to `config.capnp`, run both.

**Where Path B reaches each peer:** the rendered config writes no
address. `task serve:local` gives each external service the address its peer
listens at on this host, and prints each as it starts: the port `cluster.toml`
declares for a peer that is a bundle, and what
[`dev/serve-local.mjs`](dev/serve-local.mjs) names for canonical-hours and the
key helper, which run in no bundle. A peer that is not running fails only the
calls that reach it. To move one for a run, append its flag, by the name printed:
`task serve:local -- --external-addr=cloister.MACHE_MCP=127.0.0.1:9000`
([ADR-0075 §14, §15](docs/adr/0075-one-graph.md)). Each request through a
binding is addressed to the host and port its peer is dialled at, or to
`localhost` for a unix socket, and the peer reads that as its `Host`:
`task serve:local` gives the gateway each authority with its address, an
appended one included, in `CLOISTER_AUTHORITIES`, which the gateway refuses
to start without ([ADR-0075 §18](docs/adr/0075-one-graph.md)).

**Where Path B's configuration values come from:** the trust anchors, the
receipt key and epoch, the actor fingerprint, the vault's KEK source and
per-tenant flag, each vault service's key, the hosts it answers to and the web
pages it serves are values of one deployment. The gateway reads one only when
`cloister-router` declares it in `cluster.toml`, as an env row of the binding's
name bound to no connection
([ADR-0090 §5](docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)).
A literal row is the value. A secret row is read from the variable its
secret names, in this shell, and `task serve:local` gives it to workerd under
the row's name:

```toml
[[bundles.external.env]]
name = "INTERLACE_ACTOR_FP"
value = "sha256:<64 lowercase hex>"

[[bundles.external.env]]
name = "RECEIPT_SIGNING_KEY"
secret = "RECEIPT_SIGNING_KEY"
```

Run `task cluster:toml` after the edit, then export `RECEIPT_SIGNING_KEY`
before `task serve:local`. A value the router does not declare is empty,
whatever the shell has. Compose reads a secret from the same variable, the
one the secret names (or the one a `[[bundles.placements.secrets]]` row of
the compose placement gives it), in its environment or the `.env` file
beside `cluster.compose.yaml`. Both refuse to start while it is unset or
empty, and name it
([ADR-0074 §4](docs/adr/0074-the-graph-is-derived-cluster-toml-holds-intent.md)).
`task serve:local` reads the shell alone: the `.env` file is compose's own,
so export what it holds.

The gateway checks an `https://` upstream against the certificates this host
trusts. workerd reads them once, as it starts, from the places systems keep them
in, such as `/etc/ssl/certs`, and it does not start where it finds none. A host
that keeps them elsewhere names the file in `SSL_CERT_FILE` or the directory in
`SSL_CERT_DIR`, and `task serve:local` hands those two on from the shell
([ADR-0013](docs/adr/0013-slice-grant-enforcement.md), amended 2027-01-01).

**Where it listens:** at `127.0.0.1:8787`, so no other machine reaches it
([ADR-0078 §5](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)).
The image's config listens at every address of its container, and this run
gives workerd another. `task serve:local -- --socket-addr=mcp=<address>:8787`
moves it for a run: `mcp` is the port's name in `cluster.toml`, and workerd
takes the last address it is given. Asked there by a name, not by its address,
the gateway answers once `ALLOWED_HOSTS` holds the name
([§10](#10-hardening-for-prod)).

**Where DO SQLite lands:** Path B writes to `/data/do` by default (the OCI
image keeps its store at `/data`, the gateway's declared state, per
[ADR-0078 §4](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)).
On Linux hosts, create the directory once: `sudo mkdir -p /data/do && sudo
chown "$USER" /data/do`.

**macOS — or any host where `/data` isn't writable:** export
`CLOISTER_DO_PATH`, an absolute path to a directory that exists, before
`task serve:local`. It is read when the run starts, so nothing is rebuilt:

```sh
mkdir -p "$HOME/.local/share/cloister/do"
export CLOISTER_DO_PATH="$HOME/.local/share/cloister/do"
task serve:local
```

`task serve:local` gives the directory to workerd as
`--directory-path=do-storage=<path>` and refuses one that does not exist.
Per [ADR-0023](docs/adr/0023-host-path-resolution.md).

Path A (`task dev`, wrangler) uses `.wrangler/state/` instead — no
setup, no env-var needed. Pick Path A for fastest local iteration;
pick Path B (with `CLOISTER_DO_PATH` on macOS) when you want the
workerd-direct path closer to the OCI image's runtime shape.

**OCI image path (third option for macOS, mirrors production):**
`task image:run` composes the full build → load → retag → docker run
pipeline, with the gateway's state, the named volume `cloister-do`,
mounted at `/data`, and publishes the gateway at `127.0.0.1:8787`. One command:

```sh
task image:run                   # build + load + run, foreground
task image:run -- -d             # extra `docker run` args after `--`
task image:run -- --name dev     # name the container
```

This is the closest local approximation to how cloister runs in
production. Use it when you specifically want to validate the OCI
image path; for most dev iteration, `CLOISTER_DO_PATH` + Path B is
faster.

> **⚠️ DO SQLite is unencrypted at rest.** Whichever path you pick
> (`/data/do`, the image's `/data`, `.wrangler/state/`, `$CLOISTER_DO_PATH`, or
> `$HOME/.cache/cloister-dev/do/` for `cluster:dev`), the DO SQLite
> databases — beads, trust state, blob digests, vault ciphertext
> metadata — live on disk in plaintext SQLite files. The vault
> ciphertexts *inside* those files ARE AES-GCM-encrypted (per
> ADR-0013/0014); the bead/trust/blob tables are not. Don't drop
> production-sensitive data into a dev install. On macOS,
> `task dev:securevol` puts the files on an encrypted volume
> ([ADR-0039](docs/adr/0039-local-do-sqlite-security.md)).

### Path C — `task cluster:dev` (full cluster topology, mac-native)

Per [cluster.toml](cluster.toml), spawns cloister-router **plus**
sibling bundles (notme-identity, mache, rosary, llo) as native processes
with UDS sockets in `/tmp/cloister-dev/run/`. cloister-router and
notme-identity run under the wrangler each one's checkout installs, and the
others are binaries on your `PATH`: `mache`, rosary's `rsry` and
ley-line-open's `leyline`. One that is missing is skipped with a hint — you can
dev cloister-router alone if none of them is built. `leyline` keeps what it
parsed in `~/.mache/default.arena`, and refuses to start on one that another tree
was parsed into: its message names both trees and says how to start afresh. See
[docs/deployment/cluster-in-a-pod.md](docs/deployment/cluster-in-a-pod.md).

```sh
CLUSTER_DEV_DRY_RUN=1 task cluster:dev   # preview the launch plan
task cluster:dev                          # spawn it
```

Each process gets its bundle's env rows over this shell's environment. The
launcher gives no secret: it runs cloister-router through `wrangler dev`,
which reads one from `.env.local`, the one file it is named, under the env
row's name, and the plan names each such row. A checkout with no `.env.local`
runs too, and the plan says it has none. A secret row on any other bundle stops
the run, as it stops `task cluster:toml`
([ADR-0074 §4](docs/adr/0074-the-graph-is-derived-cluster-toml-holds-intent.md)).

Each line a process writes is printed once it is whole, after its bundle's
name, so two processes' lines never mix. A line longer than 48 KiB is printed
in parts.

Ctrl-C stops every process, and so does the end of a hypervisor-tier
bundle's process. The launcher exits with the highest status a process ended
with by itself, so a run it stopped with every bundle up exits 0.

All three paths serve cloister-router on this machine's loopback, at 8787.
Storage paths differ slightly (`wrangler` uses `.wrangler/state/...`,
`workerd` uses `/data/do` or `$CLOISTER_DO_PATH`, `cluster:dev` uses
`$HOME/.cache/cloister-dev/do/`); the DO API is identical.

### Optional path D — a workload in a microVM (macOS arm64)

This path runs one workload inside its own microVM, separate from the local
Cloister router. It is not required for Wrangler, direct `workerd`, or the
native-process cluster path.

```sh
brew install libkrunfw       # the guest kernel; the VMM itself ships with LLO
cloister runtime install     # installs LLO's digest-pinned leyline-krun-worker
cloister runtime doctor      # expect "microVM: available"
cloister runtime run /absolute/plan.json
```

`runtime install` fetches `leyline-krun-worker` from the pinned ley-line-open
release, verifies it against `schema-bridge.lock.json`, and creates the
content-addressed store under `~/.local/state/cloister/` (`cas/` for root
filesystems, `run/` for per-run state, cleaned after each run). There is no
separate storage step. `cloister runtime run` waits for the guest: a workload
that exits non-zero is reported as a run failure (exit 1), not a launch refusal.
Ctrl-C stops the run and ends `runtime run` by SIGINT, which a shell reports as
130.

**What runs today, and what does not yet.** The microVM tier runs a plan whose
root filesystem is in the store, addressed by `blake3-256:` digest. An OCI
image gets there through LLO's importer:

```sh
cloister runtime import --layout /path/to/oci-layout --image sha256:<index-or-manifest-digest>
# prints LLO's import record; "rootfs" is the plan's blake3-256 artifact digest
```

The input is an OCI image *layout* (`oci-layout` plus `blobs/sha256`), pinned by
digest. A docker store is not a layout, and tags are refused. Produce one with
`skopeo copy docker://…@sha256:… oci:DIR` or `docker buildx … --output
type=oci`. The importer verifies every blob, selects the host's Linux platform,
and writes rootfs manifest v2 (LLO v0.30.0): directories carry their modes
and symlinks are kept as links, so merged-usr and busybox images import as
they are. `--symlinks refuse` refuses an image with links, and `--symlinks
resolve` copies in-image targets instead. Device nodes are refused. A rootfs
imported before v0.30.0 has a different digest: re-run the import. One known gap: an entrypoint at the rootfs root (`/hello`, common in
scratch images) exits 127 on LLO v0.27.0 unless a workspace is mounted
(ley-line-open-fe130c). Entrypoints under a directory (`/bin/…`) run. On
v0.28.0 a root entrypoint (`/orders`) has been seen running.

**The store is a case-sensitive volume.** `runtime install` provisions LLO's
CAS volume, a case-sensitive APFS sparsebundle under
`~/.local/state/cloister/cas-volume`. It is created as you, with no sudo, and
grows on demand up to 64 GiB. The CAS root (`…/mnt/cas`) and each run's
ephemeral root (`…/mnt/run`) both live on it. Debian-based images have names
that differ only by case (perl's `Pod/` and `pod/`), which default APFS merges.
`cloister runtime storage status` shows the volume and whether it is
case-sensitive.

- **Attach.** A reboot or logout detaches the volume, and nothing re-attaches
  it at login. `cluster up`, `runtime plan` and `runtime import` re-attach it
  the next time they need the store, so its contents are still there.
  `storage status` reports a detached volume and does not attach it.
- **Space.** The image grows as rootfs trees are imported and does not shrink
  when they are removed. `hdiutil compact` reclaims freed space while the
  volume is detached.
- **Removing it.** `hdiutil detach ~/.local/state/cloister/cas-volume/mnt`
  (it refuses while a VM or an import has a file open), then delete
  `~/.local/state/cloister/cas-volume/cas.sparsebundle`. Every rootfs in it
  can be re-imported; the next `runtime install` provisions a new volume.

An earlier install's `~/.local/state/cloister/cas` is neither migrated nor
deleted. Its trees sit on a case-insensitive filesystem, so they are not
carried over. Re-import each bundle (`runtime plan` prints the exact command),
then delete the old `~/.local/state/cloister/cas` yourself to get the space
back.

For a bundle in `cluster.toml`, import with `--bundle`. It imports the image
the bundle runs, which `cluster.toml` decides
([ADR-0083](docs/adr/0083-every-placement-runs-images-by-digest-resolved-for-you.md)
§1), at the digest the lock pins for it (`--image` may be omitted, and must
match if given). It records the result on the row that pins the image, as one
row for the platform it was imported for. That row is the one that decided
the image:

- `[[images]]`: an operator's image that names a registry, or one written by
  digest. `cluster resolve` pins it, and records one written by digest at
  that digest.
- `[[localBuilds]]`: a local build, an image whose name has no registry and
  writes no digest. No registry is asked for it, so you record the digest of
  the build to run (its OCI layout's manifest digest). The refusal says so
  when the row is missing. A lock you write by hand starts
  `schema = "cloister/lockfile/v2"`, the format its rows are in.
- `[[inputs.<input>.ociBundles]]`: the image a producer that publishes several
  names for the bundle.
- `[inputs.<input>.oci]`: the image of the input that runs in the bundle.

```sh
cloister runtime import --bundle dolt --dir <cluster-dir> --layout <oci-layout-dir>
# cluster.lock.toml:
#   [[localBuilds]]
#   ref = "dolt-grpc-demo/dolt"
#   digest = "sha256:…"
#
#   [[localBuilds.rootfs]]
#   platform = "linux/arm64"
#   digest = "blake3-256:…"
#   image = "sha256:…"
```

A pin is often a multi-platform index, and the importer builds the rootfs for
this host's platform only. `platform` is what LLO read from the image's own
config, never typed. Importing the same lock on an amd64 host adds a
`linux/amd64` row and keeps the arm64 one, so one lock serves both.

Leave out `--layout` to pull the pinned image instead, as
`[registry/]repository@sha256:…`. The pull is anonymous HTTPS, so only public
images work, and a tag-only or unpinned image is refused. It is pulled as
`cluster up` pulls an image written by digest: a name with no registry is
Docker Hub's, as Docker reads it, and every byte is checked against the
digest. A local build is never pulled, so it is always imported from its
layout:

```sh
cloister runtime import --bundle dolt --dir <cluster-dir>
```

`cloister runtime plan` and `cluster up` run the row for the platform the host
runtime boots (`cloister-host-runtime guest-platform`), never the `sha256:`
image. A microvm bundle with no row for this platform, or whose rootfs is not
in the store, is refused, and the refusal prints the `runtime import` command
to run. `cluster resolve` keeps every row while the image digest is unchanged,
and drops them all when the image moves. Every command that rewrites the lock
keeps the row of each image `cluster.toml` still declares, so a local build's
row survives a `cluster resolve`.

A lock written before rows existed (`[inputs.<input>.oci] rootfs =
"blake3-256:…"` with `rootfsImage` and `rootfsSymlinks`) is refused by those
keys: the lock does not declare them, and the record does not say which
platform its rootfs is for, so it is not migrated. Remove the three keys and
re-run `runtime import`, which writes a row.

**From `cluster.toml` to running microVMs.**

```sh
cloister cluster up --env local --dir <cluster-dir>
```

This starts every bundle placed `microvm` in the env. A connection's target
starts before its source, and a cycle is refused. Each bundle counts as bound
once every socket it binds exists. That means a dependent can be granted its
channel. Health is not checked, so it is not called ready ([ADR-0071](docs/adr/0071-who-owns-a-running-workload.md) §3), and
the workload may not be listening yet. Since LLO v0.29.0 a serve channel holds
a connection that arrives before the workload listens, for up to 10 s, instead
of closing it; a client that connects later than that still retries. Sockets live in a fresh owner-only directory under
`/private/tmp` (macOS's real `/tmp`: libkrun refused a socket path through the
`/tmp` symlink). Each exposed port's `unix://` path is printed, and the
directory is removed on exit.

**Host TCP for `expose = "edge"`.** A port declared `expose = "edge"` is also
published on the host, as TCP on `127.0.0.1:<port>` (loopback only, never
`0.0.0.0`), and relayed to the bundle's socket. To publish it on another host
port, name that port as `hostPort` in a `[[bundles.placements.ports]]` row of
the bundle's placement; the bundle still listens on its own number (ADR-0069
§2). `up` prints each one:

```
cloister cluster up: edge: 127.0.0.1:3306 → dolt.mysql (art.mysql) (reachable by any local user or process on this host)
```

So the stock clients work over TCP: `mysql -h 127.0.0.1 -P 3306`, `grpcurl
-plaintext 127.0.0.1:50051 …`. Any local user or process on the host can reach an edge port;
that is what `edge` means on a developer machine. `expose = "cluster"` stays
socket-only, reachable only through declared connections, and `none` gets no
channel at all. Every edge port is bound before any bundle starts: a busy one
is refused by name (which bundle and port wanted it), with nothing started. A
connection that arrives before its bundle is bound is closed. The listeners
close before the runs are stopped, and if `up` is killed the OS closes them.

`up` stays in the foreground. Ctrl-C (or SIGTERM, SIGHUP, SIGQUIT) stops every
run in reverse order: the host runtime cancels its run through LLO, which kills
the worker's process group. If `up` is killed with `kill -9`, each host runtime
sees its stdin close and stops its run. A second signal while stopping reports
progress, and a third SIGKILLs the host runtimes. A krun worker from LLO 0.31
or later exits with its host runtime, SIGKILL included, and takes its VM with it
(ley-line-open-f963e6). One installed before that can outlive it, so re-run
`cloister runtime install` after upgrading. If
any run ends on its own, the rest are stopped and `up` exits non-zero, naming
the bundle and its status. A stop that was asked for ends `up` by its signal
once the cluster has stopped, which a shell reports as 128 plus its number: 130
after Ctrl-C, 143 after SIGTERM. SIGQUIT, whose default action writes a core,
ends it with 131 instead. After the third signal it ends with 1. Kubernetes-placed bundles are skipped with a pointer
to `cluster k8s`. Every run is also stopped at its wall-clock ceiling, which is
15 minutes for now; a service cannot yet ask for "no ceiling"
(ley-line-open-e6b1bb). The host runtime exits 124 for that stop, and `up`
reports it as the ceiling, not as a workload failure. A worked example from a
clean checkout is
[`tools/dolt-grpc-demo/microvm/`](tools/dolt-grpc-demo/microvm/README.md).

A `microvm` bundle can't declare a `confinement` grant: a path (`fs.allow`),
egress (`network.allowHosts`), a raw listener (`port`) or a credential source.
The tier can apply none of them. `cluster.toml` refuses such a declaration when
it is parsed, and names what to declare instead. The host runtime refuses a
plan that carries one, in `validate` as well as `run`, rather than run it with
the grant silently dropped.

A bundle declares what it needs, not one tier's grants, and every placement
gives it each need or refuses by name (ADR-0078). A listener is a
`[[bundles.ports]]` entry. Where the program serves on loopback alone, whatever
address it is told, the entry says `loopbackOnly = true`, and a microVM or
compose presents the port to the bundle's peers (ADR-0091). The operator's
workspace is `workspace = "read"` or `"write"` under `[bundles.external]`, and
the bundle is given it at `/work`, whatever runs it:

- compose bind-mounts `${CLOISTER_WORKSPACE:-.}` there, read-only for `"read"`.
  `cloister cluster up` runs the bundle as that directory's owner, so what it
  writes there is yours, and says who that is. `CLOISTER_WORKSPACE_USER`
  (`<uid>:<gid>`) names another user, or yours when you run compose yourself;
- a microvm plan carries it, and the host runtime refuses that plan by name
  until it can give a guest a workspace (`cloister-dc4a53`);
- any other placement is refused when `cluster.toml` is parsed.

A bundle that calls hosts outside the cluster says `outside = "any"` there too
(ADR-0078 §10). A microVM gives a guest no way out, so a bundle that declares it
is refused there when `cluster.toml` is parsed. `cloister cluster graph` says
what holds each bundle that declares none, or that nothing does.

One whose program needs root says `needsRoot = true` (ADR-0078 §11). An official
database image's does: it starts as root, gives its data to a user of its own,
and goes on as that user. Any other bundle's program keeps none of root's rights
in its container, and one that needs them ends with `Operation not permitted`.
`cloister cluster up` names each service whose image starts as root and whose
bundle does not say so.

The one grant the tier does map is confinement/v1 §6, `unixSocket.allow`.
Each entry is a host UNIX socket path, a mode (empty = connect, `bind` =
serve), and optionally a `guestPort`. With a guestPort, an unmodified workload
sees the channel as TCP on `127.0.0.1:<guestPort>`. For example, Dolt
`sql-server` with a `bind` grant on 3306 is reachable from the host as
`mysql --socket=<path>`. Since LLO v0.29.0 every guest has a bounded tmpfs
`/tmp`, so a rootfs no longer needs to ship one.

You don't write these grants by hand. Declare ports and connections in
`cluster.toml`, and `cloister runtime plan` derives the grants for a `microvm`
bundle:

```toml
# inside the `dolt` [[bundles]] entry (an external bundle, executionMode = "microvm")
[[bundles.ports]]
name = "mysql"
port = 3306
appProtocol = "art.mysql"
expose = "cluster"

[[connections]]
from = "orders"
name = "orders-db"
appProtocol = "art.mysql"

[[connections.targets]]
env = "local"
bundle = "dolt"
port = "mysql"
```

```sh
cloister runtime plan orders --workspace /tmp/ws --env local --channel-dir /tmp/cloister-host-runtime/ch
```

It plans from the `cluster.toml` and the lock in the current directory, or in
the one `--dir` names.

Each exposed port becomes a `bind` grant on `<channel-dir>/<bundle>.<port>.sock`
with `guestPort` set to the port. Each connection becomes a connect grant on the
target's socket, so the `dolt` plan binds the same path the `orders` plan
connects to, and the two plans join without a broker. `--env` (default `local`)
picks which target row is used. `--channel-dir` (default
`/tmp/cloister-host-runtime/ch`) must be a canonical absolute path short enough
that every socket path fits in 103 bytes, with no trailing slash. You don't
need to create it: before a launch, the host runtime creates any missing parent
directory of a `bind` grant's socket with mode 0700. LLO refuses to start a
guest whose bind directory is missing. A parent that exists but is not a
directory (a symlink included) is refused.

`runtime plan` validates `cluster.toml` with the same pipeline as
`task cluster:toml`, so a typo'd key or a duplicate bundle fails here too. So
does a connection with a bundle at either end that isn't placed in the
environment a target row names. §6 grants can't be written by hand under
`confinement`; they come only from ports and connections.

Apart from those declared channels, the guest has no network at all. There is
no virtual NIC, UDP is denied, and undeclared loopback ports are refused. That
is the isolation property this tier exists for.

### Editing the cluster shape

Add a bundle, change a connection, tweak storage paths? Edit
[`cluster.toml`](cluster.toml) at the repo root, then run:

```sh
task cluster:toml cluster:ts               # the cluster's generated files, then this repository's cluster.ts
```

`task cluster:toml` is `cloister cluster generate --dir .`, the command an
operator runs in their own cluster directory. It parses your edit, validates
it against `ClusterSchema`, rewrites `cluster.toml` in canonical form
(alphabetical key order within tables, integer normalization like
`port = 9_999`, bundle-group placement), and regenerates the gateway's
directory, `gateway/` (its declaration, `gateway.json`, and the workerd config
its image serves, `config.capnp`,
[ADR-0090](docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)),
and `cluster.compose.yaml`. `task cluster:ts` then regenerates
`src/generated/cluster.ts`, which this repository's rails and tests read
([ADR-0087](docs/adr/0087-a-page-that-restates-a-declaration-is-rendered-from-it.md)).
`task lint` fails while either is stale, and names the task that regenerates
it. Commit what they change.

After you add, edit or remove an `[inputs.*]` row, run `task cluster:resolve`
first. It writes `cluster.lock.toml`, what each input's `server.json` says, and
`task cluster:toml` refuses a lock that is not that `cluster.toml`'s, naming
each difference ([ADR-0026](docs/adr/0026-tool-composition-model.md), amended
2026-12-27).

One more task checks without writing:

```sh
task cluster:toml:check-drift                        # drift gate — task lint runs this
```

`cluster.toml` is the operator surface ([ADR-0025](docs/adr/0025-bidi-toml-pipeline.md));
`manifest/cluster.capnp` remains the substrate
schema authority. `src/generated/cluster.ts` is a derived artifact
(committed for review-time visibility; regenerated whenever
cluster.toml changes). The TOML reader fail-fasts on schema or
semantic violations — garbage in, error out.

## 5. Smoke tests

With no upstream running, `/health` answers:

```sh
# Liveness
curl -s http://localhost:8787/health | jq
```

Every `POST /mcp` carries a lease, a signature by a certificate notme issued
([how a client sends one](docs/integration/mcp-client.md#auth-every-call-carries-a-lease)).
The gate is off only in dev mode with no authority
([ADR-0053](docs/adr/0053-lease-gate-authority-resolution.md)), so a call sent straight
to `:8787` without one is refused: HTTP 401 with JSON-RPC error `-32001`, or
HTTP 503 with `-32005` while the gateway has no CA bundle to check a lease
against ([failure modes](docs/integration/mcp-client.md#common-failure-modes)).

```sh
# Unsigned: the gate refuses it (401, or 503 with no CA bundle)
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://localhost:8787/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","method":"tools/list","id":1}'
```

The calls below go through the harness shim at `127.0.0.1:8799`, which signs
each request it forwards with a certificate under the gateway's trust root,
printed by the program `HARNESS_SHIM_CERTIFICATE_COMMAND` names
([src/harness-shim](src/harness-shim/README.md#run-it)); `cloister run` starts
one for its agent, with the run's certificates. The shim relays a 2xx answer
once its receipt verifies against the key the shim is given,
`HARNESS_SHIM_RECEIPT_KEY`: the gateway signs receipts
([`RECEIPT_SIGNING_KEY`](#10-hardening-for-prod), or notme's signer), and the
shim is given the public key it signs with. Where the gateway names an actor,
as one with `task dev:bootstrap`'s values does, the shim is given that
fingerprint too, `INTERLACE_ACTOR_FP`'s value as `HARNESS_SHIM_RECEIPT_ACTOR_FP`
([what it checks](src/harness-shim/README.md#what-it-checks)). An answer
without a valid receipt reaches you as `502 shim_receipt_refused`. A shim
named a file by `HARNESS_SHIM_RECEIPT_LOG` keeps each receipt there, with what
it commits to, before it relays the answer, as the one `cloister run` starts
does, and `cloister receipts verify` checks that file at any later time
([what it keeps](src/harness-shim/README.md#what-it-keeps)).

```sh
# List the MCP tools cloister exposes (bead_* + lsp_* + lifecycle)
curl -s -X POST http://127.0.0.1:8799/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","method":"tools/list","id":1}' \
  | jq '.result.tools[].name'

# Create + list a bead (uses the BEAD_STORE Durable Object — no network)
curl -s -X POST http://127.0.0.1:8799/mcp \
  -H 'Content-Type: application/json' \
  -d '{
    "jsonrpc":"2.0","id":1,"method":"tools/call",
    "params":{"name":"bead_create","arguments":{"repo":"/tmp/demo","title":"hello"}}
  }' | jq
```

You should see the gateway's own six `bead_*` tools, and the tools of each
upstream that answers. One that isn't running leaves its tools out of the
list, and the others still work. The gateway asks mache at the URL
`MACHE_MCP_URL` names in `wrangler.toml` (Path A), or at the address
`task serve:local` prints for `cloister.MACHE_MCP` (Path B). The port is the
same.

## 6. Wire upstreams (only what you need)

### a) `ley-line-open` — for `lsp_*` and `reparse` / `enrich` / `status`

[Its page](docs/tenants/llo-mcp.md) says what its tools do. The cluster runs it
as its bundle `llo`, under compose and with `task cluster:dev` (Path C). For
Path A or B, start it on the port `LLO_MCP_URL` names in `wrangler.toml` (A) or
the one `cluster.toml` declares for the bundle (B). Both are `8384`:

```sh
leyline daemon --mcp-port 8384 --mcp-no-auth
```

The daemon listens on loopback. Without `--mcp-no-auth` it asks each caller
for a token, which nothing gives the gateway
([c](#c-what-no-deployment-does-yet)).

Verify cloister can reach it, through the shim ([§5](#5-smoke-tests)):

```sh
curl -s -X POST http://127.0.0.1:8799/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call",
       "params":{"name":"status","arguments":{}}}' | jq
```

Expect `{"phase":"ready",...}`. An error `-32603` that says
`upstream unreachable` means that the daemon isn't up. One that says
`neither service binding "LSP_MCP" nor URL var "LLO_MCP_URL" configured` means
that the gateway was given no address for it.

### b) `notme` — for `/identity/*`

```sh
cd ../notme/worker
wrangler dev --port 8788
```

Then from cloister:

```sh
curl -s http://localhost:8787/identity/health | jq
```

If notme isn't running, wrangler answers `/identity/*` in its place, with a
503 that says so. A gateway that workerd serves answers 502. The rest of
cloister keeps working either way.

### c) What no deployment does yet

> **This section sent the gateway to the daemon through `notme-proxy`.**
> Corrected 2026-07-28 (`cloister-af3d5d`, `ley-line-open-6569de`) and
> 2026-12-27 (`cloister-ca2582`). A companion carries capnp tool calls
> ([ADR-0005](docs/adr/0005-internal-wire-leyline-net.md)), and the daemon
> speaks MCP.

**Nothing gives the gateway the daemon's token** (its own ADR-0022), so the
daemon is started without that gate. The vault sends a token for a backend
([ADR-0092](docs/adr/0092-a-backends-credential-is-the-vaults.md)), and over TLS
alone, which the daemon does not speak. The hop then has no identity, and with no
identity there is nothing for scope to bind to: `task smoke` verifies
**dispatch**, not authorization. Do not read a green smoke as evidence the trust
surface works. Under compose, who may call the daemon is who is on its network,
the gateway's host alone ([ADR-0075 §21](docs/adr/0075-one-graph.md)).

See [ADR-0002](docs/adr/0002-edge-router-protocol-agnostic-backends.md#capability-boundary).

## 7. Install the CC plugin (optional but recommended)

Keeping `lsp_*` fresh during long Claude Code sessions is handled by
**ley-line-open's** `leyline-stale-sync`, not by cloister. It auto-fires
`reparse` on every Edit/Write/MultiEdit/NotebookEdit, talking to the LLO
daemon directly:

```sh
# In a Claude Code session:
claude plugin add ~/path/to/ley-line-open/wrappers/claude-code
```

See
[wrappers/claude-code/README.md](https://github.com/agentic-research/ley-line-open/tree/main/wrappers/claude-code)
for the plugin contract and configuration.

> Cloister shipped its own `cloister-stale-sync` (routing `reparse`
> through cloister at `:8787`) until 2026-07-27. It was retired:
> ley-line-open owns the parse / LSP surface per ADR-0035, and installing
> both plugins double-fires `reparse` on every edit.

## 8. Verify the full chain

The fast path: `task smoke` spins up leyline + cloister on private ports,
exercises the full chain, and tears everything down. Use this in CI or
whenever you want a single-command "is the chain wired?" check.

```sh
task smoke
```

The script (`dev/e2e-smoke.sh`) runs the gateway in dev mode with no
authority, so the lease gate is off, and leyline with `--mcp-no-auth`. It
takes `leyline` from `LEYLINE`, or else from the debug build of a
ley-line-open checkout beside this one, and `mache` from `MACHE`, or else from
your `PATH`.

If you'd rather drive it manually with
`leyline daemon --mcp-port 8384 --mcp-no-auth`,
cloister running, and the shim in front of it ([§5](#5-smoke-tests)):

```sh
# 1. Edit a file (any way you like)
echo 'fn main() {}' > /tmp/demo/main.rs

# 2. Trigger reparse (the plugin does this automatically on Edit/Write)
curl -s -X POST http://127.0.0.1:8799/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call",
       "params":{"name":"reparse","arguments":{"source":"/tmp/demo/main.rs"}}}'

# 3. Now lsp_hover sees the new content
curl -s -X POST http://127.0.0.1:8799/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call",
       "params":{"name":"lsp_hover","arguments":{"file":"/tmp/demo/main.rs","line":0,"col":3}}}'
```

If the second call returns `fn main()` info, the chain
`CC → cloister → LLO` is wired correctly.

## 9. Ship it as a container

```sh
task image:tools  # one-time — melange and apko, installed with Go
task apk:keygen   # one-time — generate the melange signing key
task image:load   # melange build → apko compose → docker load, as cloister:0.1.0
docker run --rm --cap-drop ALL --security-opt no-new-privileges:true \
  -p 127.0.0.1:8787:8787 -v cloister-do:/data -v "$PWD/gateway:/etc/cloister:ro" \
  -e 'CLOISTER_AUTHORITIES={}' cloister:0.1.0
```

`task image:run` runs the same, once `task cluster:toml` has rendered
`gateway/`. The image carries the gateway's code and no
config: its command serves `/etc/cloister/config.capnp`, which is the
`gateway/config.capnp` that `task cluster:toml` renders from `cluster.toml`,
so every run gives it the cluster directory's `gateway/` there, read-only
([ADR-0090 §4](docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)).
Without it, workerd stops at start. A `docker run` of your own serves the files
that are there, so run `task cluster:toml` after an edit to `cluster.toml`. Its
Durable Objects live at `/data`, here
the named volume `cloister-do`, which takes the image's ownership of `/data`. The
gateway needs none of root's rights, so the run takes them all away, as compose
does ([ADR-0078 §11](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)).
Run alone like this, the gateway gives none of its connections an address, so
each fails at its first dial; `task cluster:up` runs it with its bundles. A
placement gives the gateway the authority of each address it gives, in
`CLOISTER_AUTHORITIES`, and the gateway stops at start without it, so a run
that gives none says so, `{}`
([ADR-0075 §18](docs/adr/0075-one-graph.md)). It answers at
`http://localhost:8787`. Asked by a public name, it answers 404 until
`ALLOWED_HOSTS` holds that name ([§10](#10-hardening-for-prod)).

`task image:check` parses `melange.yaml` + `apko.yaml` end-to-end without
running a real build, and CI builds the image and starts this repository's
cluster with it (`task smoke:compose-serves`). The output image is
distroless: workerd + the cloister bundle, runs as uid `65532`, no shell, no
pkgmgr. See
[docs/ARCHITECTURE.md#packaging-melange--apko](docs/ARCHITECTURE.md#packaging-melange--apko)
for the layout.

## 10. Hardening for prod

When you move past local dev, set:

```sh
# wrangler.toml [vars], or an env row of cloister-router (Path B).
ALLOWED_HOSTS="cloister.example.com"
ALLOWED_ORIGINS="https://app.example.com,http://localhost:*"
```

`ALLOWED_HOSTS` names the hosts the gateway is reached by, comma-separated, each
written as a URL writes it: in lowercase, with no port. A gateway answers to its
own names alone. It has some whatever this holds: an IP address, `localhost`,
and the name its placement gives it, so one reached on its own machine needs no
entry. One reached by a public name, on Cloudflare or behind a tunnel or a proxy
that keeps the client's `Host`, needs that name here. Until it has it, every
request gets a 404 of 256 zeros, and the gateway's log says which host was asked
for (`"target":"router","op":"name"`). `*` alone names every host
([ADR-0002](docs/adr/0002-edge-router-protocol-agnostic-backends.md), amended
2026-12-26).

`ALLOWED_ORIGINS` names the web pages the gateway serves, by their origins,
comma-separated: a scheme, a host, and a port where it is not the scheme's own,
as a browser writes one, with no path. `*` for the port names every port, and
`*` alone names every page. Left empty, it names none, which is what a client
that runs in no page needs: a request without `Origin` is served whatever it
holds. A page it does not name gets 403 at `/mcp`, and the gateway's log says
which origin asked
([ADR-0015](docs/adr/0015-mcp-spec-alignment.md), amended 2026-12-26). A page
it names needs a lease as every other client does.

**Put a rate limit in front of a gateway others can reach**: a rate limiting
rule on Cloudflare, or a limit in the proxy it stands behind. The gateway counts
no request before it has checked its lease. After that the vault holds each peer
to a budget of its own, and no other route does
([ADR-0053](docs/adr/0053-lease-gate-authority-resolution.md), amended
2026-12-28).

**Give the Interlace lease gate its authority** (ADR-0007). The gate
always enforces, and with no authority it fails closed (`-32005 CA bundle
unavailable`). It is off only under `CLOISTER_MODE=dev` with no authority set
([ADR-0053](docs/adr/0053-lease-gate-authority-resolution.md)), so unsetting
`INTERLACE_ROOT_PUBKEY` does not turn it off. `task dev` names `.env.local` to
`wrangler dev`, which binds it over `wrangler.toml`'s `[vars]`:

```sh
# .env.local (gitignored; `task dev:bootstrap` adds the first two)
INTERLACE_ROOT_PUBKEY=<base64-of-master-pubkey>
INTERLACE_ACTOR_FP=<that key's fingerprint, sha256:...>
INTERLACE_MASTER_PUBKEY=<the same key>
# Interlace 0.2.0 receipts: the gateway signs each answer a lease admitted, and
# a peer, the harness shim among them, refuses one without a valid receipt
RECEIPT_SIGNING_KEY=<base64 of the signer's 64-byte Ed25519 keypair: its seed, then the seed's public key>
RECEIPT_EPOCH=1
```

`INTERLACE_ROOT_PUBKEY` is the key the authority signs with now, and the
gateway takes the CA bundle of no other
([ADR-0007](docs/adr/0007-interlace-substrate.md), amended 2026-12-24).
`INTERLACE_MASTER_PUBKEY` is the key it publishes as its actor's, in its
discovery index and identity bridge, and `INTERLACE_ACTOR_FP` is that key's
fingerprint. When the authority rotates its master key, give the gateway the
new one as both, and its fingerprint. Until then it refuses each lease with
`-32005`, and its log names both keys. While the actor's key and fingerprint
do not match, the pages that publish them answer 503, and its log names both
fingerprints. signet prints the key of an authority that is running, and the
fingerprint is the SHA-256 of its 32 bytes:

```sh
key=$(signet authority pubkey --url https://auth.notme.bot)
echo "$key"
echo "sha256:$(printf %s "$key" | base64 -d | shasum -a 256 | cut -c1-64)"
```

For a local notme, delete the `INTERLACE_ROOT_PUBKEY` and `INTERLACE_ACTOR_FP`
lines of `.env.local` and run `task dev:bootstrap` again, which adds the key
notme signs with now and its fingerprint. Then give `INTERLACE_MASTER_PUBKEY`
the same key, if the file sets it.

The gateway records the public half of `RECEIPT_SIGNING_KEY` at
`RECEIPT_EPOCH` before it signs, and serves it at
`/interlace/ca-bundle/<epoch>`, where a peer or an auditor finds it. Each
receipt names the actor by `INTERLACE_ACTOR_FP`, whichever key signs it, so a
peer is given that fingerprint with the key it checks receipts by. An epoch
holds one key, so to rotate, set a new key and a higher epoch together: a new
key at an epoch already recorded, or an epoch older than the newest recorded,
signs nothing, and the gateway logs why. Node makes a key, whose last 32 bytes
are its public half:

```sh
node -e '
  const { d, x } = require("node:crypto").generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  console.log(Buffer.concat([d, x].map((half) => Buffer.from(half, "base64url"))).toString("base64"));
'
```

> **Why not `.dev.vars`?** Named no file, `wrangler dev` binds `.dev.vars`
> in place of `.env.local`, so one there dropped every value of
> `.env.local`, the vault's key among them, and an `INTERLACE_ROOT_PUBKEY`
> fell back to `wrangler.toml`'s empty default. Every launch now names the
> files wrangler binds, and none names `.dev.vars`; `task lint` and each
> launch refuse one in the checkout. wrangler binds no variable of your
> shell either: a value reaches the Worker from a file it is named, or as a
> `--var`. See [config sources](docs/reference/config-sources.md).

A deployment on Cloudflare reads no `.env.local`. It gives each setting its
value in `wrangler.toml`'s `[vars]`, or on the deploy's command line, as
`--var NAME:value`. It gives each secret (`RECEIPT_SIGNING_KEY`, the binding
each vault service names for its key, and the variable an `env://` key source
names) with `wrangler secret put NAME`. Give no
setting that way: a deploy replaces a secret with the `[vars]` entry of its
name, an empty one too
([ADR-0090 §5](docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)).

`POST /mcp` requires a Signet lease cert, which notme issues
([§5](#5-smoke-tests)).

Under workerd (the image, `task serve:local`, compose), the gateway reads
each of these only when `cloister-router` declares it in `cluster.toml`, as
in Path B above
([ADR-0090 §5](docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)).
Compose writes a literal value into the compose file, and takes a secret one
from a variable of the environment it runs in, which the file names and does
not hold.

**Optional: keep your beads in rosary.** Two sets of tools write beads. The
`bead_*` ones write the gateway's own store, which is deprecated
(`cloister-f34f7b`). The `rsry_*` ones are
[rosary](docs/tenants/rosary-mcp.md)'s, and take rosary's own arguments:
`rsry_bead_create` names its repository by a `scope` or a `repo_path`, where
`bead_create` takes a `repo`. A client chooses by the tool it calls, and there
is no setting. The gateway attests a call of either that writes a bead, since
the `/mcp` route names the tool (`[[routes.mcp.attests]]` in `cluster.toml`;
[ADR-0033](docs/adr/0033-bd-substrate-binding.md), Amendment 3).

An isolate logs `bead_create.legacy_backend` once, when it first makes a bead
in the gateway's own store. Look for it in the gateway's log, or with
`wrangler tail`, to see which deployments still do.

**Other prod knobs:**
- mount a persistent volume at `/data`, the gateway's declared state,
  where the apko image keeps the DO SQLite files (ADR-0078 §4). A volume
  mounted at `/data/do`, as before ADR-0078 §4, fails to start: the
  image makes that path a file
- give each vault service its key, as a secret (below)
- terminate TLS at a reverse proxy (cloister speaks HTTP at the
  workerd boundary; TLS is upstream of the substrate)

### A vault service's key

`/vault/proxy/<service>` sends a call to the upstream its service declares,
with the service's key in it. `cluster.toml` names the callers the service
admits and the binding that holds the key, and never the key
([ADR-0058](docs/adr/0058-vault-credential-source.md), amended 2026-12-29).
This repository declares `anthropic` and `openai`, and names the binding of
each. They admit no caller until you name one, in the service's
`[[gateway.vaultProxyServices]]` table:

```toml
credentialBinding = "ANTHROPIC_API_KEY"
defaultAllowedSubs = ["sha256:<64 lowercase hex>"]  # the peer a caller's lease names, or a glob
```

Where workerd runs the gateway (the image, `task serve:local`, compose,
Kubernetes), declare the binding on the gateway's host as a secret, and list
it in that bundle's `holdsCredential`:

```toml
[[bundles.external.env]]
name = "ANTHROPIC_API_KEY"
secret = "ANTHROPIC_API_KEY"
```

The upstream is a host outside the cluster, so that bundle also says
`outside = "any"` in its `[bundles.external]` table, as this repository's does.
A cluster whose vault has a service and whose gateway does not is refused.

Then run `cloister cluster generate`. The placement sets the binding from its
own store: compose and `task serve:local` from the variable the secret names,
Kubernetes from a `Secret`, whose name there a
`[[bundles.placements.secrets]]` row gives
([ADR-0074 §4](docs/adr/0074-the-graph-is-derived-cluster-toml-holds-intent.md)).
A row that writes the key as a literal is refused. On Cloudflare, give the
Worker the secret: `wrangler secret put ANTHROPIC_API_KEY`. Under `task dev`,
and in a `cloister run`, give it in `.env.local`. A run itself gives the service
its harness uses the key it was started with, or none in audit.

The vault reads the binding at each call and stores nothing of it, so a key is
changed where the deployment keeps it. A service that admits callers and whose
key is not given refuses each call with a 404: the gateway's log names the
binding, and `cloister cluster generate` names the service.

A `/mcp` backend can use a service too, for an MCP server that asks for a token,
and so can an input that brings one
([§12](#12-reference--adding-a-new-mcp-fronted-service), step 3). The service
needs its key then, whether it admits a caller or not.

### Vault KEK — never in committed config

The vault can also store a credential for one caller, sealed under a key of its
own, the KEK. Nothing in the gateway stores one yet, so a gateway whose
services each name a binding asks for no KEK, and this section is for one that
does (ADR-0058, "What is still open"). Where the image runs, only an `env://`
key source reaches the vault, since only `task serve:local` gives the key
helper an address.

The credential vault DO derives its envelope-encryption KEK from a
secret it resolves when it first needs it. Per [ADR-0014 v2](docs/adr/0014-pluggable-kek-source.md)
(amendment 2026-05-12, `cloister-125199`), `VAULT_KEK_SOURCE` MUST be
a non-empty URL spec — empty/unset throws when the vault first needs its
key. The legacy `VAULT_KEK_SECRET` plaintext text binding has been deleted.

For **local dev** under `task dev` (wrangler dev): `task dev:bootstrap`
writes a per-user KEK to
`.env.local` (gitignored) with `VAULT_KEK_SOURCE=env://DEV_VAULT_KEK`.
That's it — no Keychain setup needed, no sidecar to run. The future
v2b amendment will tighten `env://` to require an age-encrypted carrier;
for now plain hex bytes in `.env.local` is the dev path.

The vault reads these schemes:

| Scheme | Where the KEK lives |
|---|---|
| `env://NAME` (today) | the binding `NAME`: a Worker secret on Cloudflare, and where workerd runs, a secret of the gateway's host that the render binds (below). v2b will require age-encrypted carrier. |
| `keychain://service-name` | macOS Keychain, read by the key helper (below). The account is `cloister` unless the helper's `KEYCHAIN_ACCOUNT` names another. |
| `secret-tool://service-name` | Linux libsecret (Secret Service), read by the key helper through the same `keyring` crate as `keychain://`, with the same account. |
| `keyring://service/account` | the OS keyring, read by the key helper, with both halves in the URI. |
| `op://vault/item/field` | 1Password, read by a key helper built with `host-extras`, which `task rs:sign:helper` does not build. It requires `LEYLINE_SIGN_OP_BIN`, the absolute path of the `op` binary (e.g. `/opt/1Password/bin/op`). |
| `apple-password://server/account` | Apple Passwords on macOS, read by a key helper built with `host-extras`. It requires `LEYLINE_SIGN_SECURITY_BIN` (typically `/usr/bin/security`). |
| `http(s)://…` | asked of whatever is bound as `KEK_HELPER`, as every scheme but `env://` is. `leyline-sign-helper` reads none of these, so it takes a helper of your own that answers `GET /resolve` for the URL. |

A `file://` spec is refused: it read a disk bound as `KEK_DISK`, and no
deployment binds one (ADR-0014, amended 2026-12-09).

The vault derives its key from the bytes its source gives, as they are: an
`env://` text's UTF-8, and the bytes the key helper answers with, which end
with no line end, since the helper trims trailing CR and LF from what it
reads. A helper of your own is read the same way, so it sends the key's
bytes and nothing after them. The vault keeps the spec of the key it takes
and refuses another (`cloister-fbc6eb`), and it refuses a key that does not
unseal every credential it holds, as a key changed at its source does not:
give the source back the key they were sealed under. To change the key,
delete the vault's credentials and store each again; to change the spec,
clear its pin as well. Each refusal says how
([ADR-0014](docs/adr/0014-pluggable-kek-source.md), amended 2026-12-23).

#### The key helper

Every scheme but `env://` is read by the key helper, ley-line-open's
`leyline-sign-helper` ([ADR-0019](docs/adr/0019-sign-only-helper-protocol.md)),
which replaced the JS sidecar `scripts/kek-helper.mjs` (`cloister-99165e`,
`cloister-993bef`). The vault asks it `GET /resolve?url=<spec>` through
its `KEK_HELPER` binding. `task rs:sign:helper` builds it from the
revision `rs/crates/cas/Cargo.toml` pins, and what each scheme reads is
that revision's `rs/ll-open/sign/src/host/keystore.rs`. Its `POST /sign`
signs with a key it never returns, the heap isolation
[ADR-0018](docs/adr/0018-notme-co-location.md) requires. `GET /resolve`
returns a key's bytes, which is how the vault gets its own, so the helper
answers it only for what its allow-list names. Four things hold today:

- **Only `task serve:local` gives `KEK_HELPER` an address**, the helper's
  `127.0.0.1:8786`. `task dev` (wrangler dev) binds no `KEK_HELPER`, and
  compose and the image give it none, so a helper scheme reaches the vault
  under `task serve:local` alone.
- **`/resolve` refuses a URL (403) until the helper's
  `LEYLINE_SIGN_RESOLVE_ALLOW` names it**: a comma-separated list of
  prefixes, each matched from the start of the URL. The helper refuses to
  start when an entry contains `master`, `signing`, `-sk` or `_sk`, in any
  case. It reads the entry, not what the entry would match, so name the
  vault's item whole: `keychain://com.cloister/` would let `/resolve`
  return every item under it, a signing key's included.
- **The vault asks the helper with a caller token, and asks nothing
  without one.** It sends `Authorization: Bearer <token>`, the token bound
  as `KEK_HELPER_TOKEN`, a secret of the gateway's host. `task helper:start`
  gives the helper the same token as its one caller, `vault`
  (`LEYLINE_SIGN_CALLER_TOKENS=vault=<token>`), with `--require-auth`, so
  the helper answers a request without it with 401 and refuses to start
  with no token at all. Both read the shell's `KEK_HELPER_TOKEN`. A token
  is letters, digits and `- . _ ~ + /`, then any number of `=`, as RFC 6750
  §2.1 writes one; `openssl rand -hex 32` makes one. The vault refuses
  one outside that grammar before it sends anything, and so does
  `task helper:start` before it builds
  ([ADR-0019](docs/adr/0019-sign-only-helper-protocol.md), amended
  2026-12-23). The token is the helper's one check of who asks: it listens
  on loopback TCP, which carries no peer user
  ([threat model](docs/security/threat-model.md) rows 15.2 and V.5).
- **The helper `task helper:start` runs signs nothing.** The vault asks it
  for a key's bytes and never for a signature, so the task gives it a
  signing list that allows nothing, with `--require-sign-allow`, and it
  answers the vault's token 403 on `POST /sign`
  ([ADR-0019](docs/adr/0019-sign-only-helper-protocol.md), amended
  2026-12-26).

No supervisor unit ships: `task helper:start` runs the helper in the
foreground, and the launchd and systemd units ADR-0019 asks for are in
neither repository.

The macOS-Keychain flow:

```sh
# 1. Stash a high-entropy KEK in your login keychain (one-time setup).
security add-generic-password \
  -a cloister -s com.cloister/kek \
  -w "$(openssl rand -hex 32)"

# 2. Make the caller token the vault sends the helper. The helper and
#    the gateway each read it from this variable (above).
export KEK_HELPER_TOKEN="$(openssl rand -hex 32)"

# 3. Start the helper (a separate process: workerd is a sandboxed V8
#    isolate with no child_process), allowing /resolve that item alone.
export LEYLINE_SIGN_RESOLVE_ALLOW="keychain://com.cloister/kek"
task helper:start    # binds 127.0.0.1:8786, answers KEK_HELPER_TOKEN alone, signs nothing
```

Then declare the key source on the gateway's host in `cluster.toml`,
among that bundle's other `[[bundles.external.env]]` rows (TOML adds the
row to the last `[[bundles]]` table above it):

```toml
[[bundles.external.env]]
name = "VAULT_KEK_SOURCE"
value = "keychain://com.cloister/kek"

[[bundles.external.env]]
name = "KEK_HELPER_TOKEN"
secret = "KEK_HELPER_TOKEN"
```

and, in another shell with the same `KEK_HELPER_TOKEN` exported, render the
config and serve it:

```sh
task cluster:toml
task build:local serve:local
```

The spec is written as a literal because it names the item, not the key.
`export VAULT_KEK_SOURCE` would not reach the gateway: `task serve:local`
gives workerd the rows its host declares (ADR-0090 §5). The token is a
secret: `task serve:local` reads it from the variable its secret names,
`KEK_HELPER_TOKEN`, the one `task helper:start` read, and
`cloister cluster generate` refuses the row written as a literal, and a
literal key source the helper reads with no token row. The gateway's host
lists `KEK_HELPER_TOKEN` in its `holdsCredential`, as this repository's
clusters do: lint Inv 2 refuses a host that declares the row and does not
list it, and keeps it off every other bundle's Worker.

The helper's default `host` build reads `keychain://`, `secret-tool://`,
`keyring://` and `file://`. A build with `host-extras` adds `op://` and
`apple-password://`, and brings `nono` into the helper's dependencies for
their URI checks (threat-model row 17.1). The vault refuses a `file://`
spec before it asks the helper (above).

A helper of your own that signs, for a caller other than the vault, takes a
list of what each caller may sign with,
`LEYLINE_SIGN_SIGN_ALLOW=<caller>=<prefix>[,<prefix>...][;...]`. See
ADR-0019 §"Normative requirements" #14 for the grammar + worked
examples. Pass `--require-sign-allow` with it: a helper given no list takes
any URL its keystore reads, and one with the flag refuses to start.

**Round-trip check** (proves Keychain → helper → bytes works on your
machine):

```sh
NAME="cloister-kek-test-$(date +%s)"
KEK_HEX="$(openssl rand -hex 32)"
export KEK_HELPER_TOKEN="$(openssl rand -hex 32)"
security add-generic-password -a cloister -s "$NAME" -w "$KEK_HEX"
task rs:sign:helper    # build first, so the wait below is for the helper's start alone
LEYLINE_SIGN_RESOLVE_ALLOW="keychain://$NAME" task helper:start > /tmp/leyline-sign-helper.log 2>&1 &
for _ in 1 2 3 4 5 6 7 8 9 10; do curl -fs http://127.0.0.1:8786/healthz > /dev/null && break; sleep 1; done
# The token goes in a header curl reads from its input, not its arguments,
# which other processes on the machine can read.
RESOLVED="$(printf 'Authorization: Bearer %s\n' "$KEK_HELPER_TOKEN" | curl -s -H @- "http://127.0.0.1:8786/resolve?url=keychain://$NAME")"
[ "$RESOLVED" = "$KEK_HEX" ] && echo "OK: round-trip" || echo "FAIL"
kill %1 2>/dev/null
security delete-generic-password -a cloister -s "$NAME"
```

The check was run on macOS on 2026-05-11 (cloister-268a01) against the JS
sidecar and on 2026-05-13 (cloister-2a0faa) against the Rust helper.
`/resolve` has refused what its allow-list does not name since
`cloister-7aaab1`, and `task helper:start` has run the helper with the
vault's caller token since ADR-0019's amendment of 2026-12-23, so the check
now sets `LEYLINE_SIGN_RESOLVE_ALLOW` and sends the token; no run of it
since those lines were added is recorded here. If you see `FAIL`, check
`/tmp/leyline-sign-helper.log`: usually the helper didn't bind (port in
use), the item is not on its allow-list (403), or the token is not the one
the helper was given (401).

For OCI / Cloudflare deployments where "Keychain" isn't a thing,
use `env://NAME` — the keychain backends are explicitly for bare-metal
self-host. On Cloudflare, `NAME` is a Worker secret
(`wrangler secret put NAME`). Where the gateway's image runs (compose,
`task serve:local`), its host declares the key source as a literal and
`NAME` as a secret in `cluster.toml`, among its other
`[[bundles.external.env]]` rows, and lists `NAME` in its
`holdsCredential`:

```toml
[[bundles.external.env]]
name = "VAULT_KEK_SOURCE"
value = "env://VAULT_KEK"

[[bundles.external.env]]
name = "VAULT_KEK"
secret = "VAULT_KEK"
```

`cloister cluster generate` binds `VAULT_KEK` on the gateway's Worker,
and refuses the row written as a literal, which would put the key in
`cluster.toml`. Compose then refuses to start until `VAULT_KEK` is set in
the environment it runs in, and `task serve:local` until it is set in its
shell ([ADR-0014](docs/adr/0014-pluggable-kek-source.md), amended
2026-12-20; [ADR-0090](docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md) §5).
The legacy plaintext `VAULT_KEK_SECRET` text binding is
gone per ADR-0014 v2; production paths use the URL-spec resolver
end-to-end.

### Off-platform peers (CF Tunnel / WARP)

Cloister doesn't run a userspace WireGuard daemon — workerd has no kernel
access and the distroless apko image runs unprivileged. Off-platform
peers (laptops, IoT, agents in another constellation, self-hosted
services behind NAT) reach cloister through Cloudflare's edge: the peer
runs `cloudflared` (server-shaped) or `WARP` (client-shaped — literally
WireGuard managed by Cloudflare), CF anycast handles the rendezvous, and
Interlace `.well-known/interlace/index.json` (per ADR-0007) negotiates
identity on top.

See [`docs/deployment/off-platform-peers.md`](docs/deployment/off-platform-peers.md)
for the full deployment pattern, including a commented `cloudflared`
sidecar slot in `apko.yaml` for self-hosted deployments that want
CF Tunnel egress baked into the image.

## 11. What just happened — anatomy of an authenticated `bead_create`

You've installed it, run it, hit `/health`, and the smoke test
`bead_create` round-tripped. Worth a minute to look at what the
substrate actually does on that one call — because the §13.2 "silence
is evidence" invariant cloister publishes only holds if all the parts
below show up.

When the gate enforces, as it does in every configuration but dev mode with
no authority ([ADR-0053](docs/adr/0053-lease-gate-authority-resolution.md)), and an MCP
client sends `POST /mcp` with a `tools/call bead_create` for repo
`/r/example`:

```
client POST /mcp ─→ McpEdgeRoute.handlePost
                        │
                        ├─ lease-middleware.ts: verifyAndUpsertLease
                        │     ↳ header parse → wasm32 cert chain verify
                        │       → Ed25519 sig → scope → seen_nonces
                        │       → TrustStore.verifyLeaseAndAdvanceChain
                        │           (one atomic transaction;
                        │            peer_lease_counters chain advances)
                        │
                        ├─ McpEdgeRoute.callTool(req, env, lease, nowMs)
                        │     ↳ tool_name == "bead_create" →
                        │       runBeadCreateOrchestrator(req, env, lease)
                        │           ↳ toolArguments("bead_create", arguments)
                        │               → the arguments its schema reads, or -32602
                        │           ↳ src/storage/bead-canonical.ts
                        │               → canonical bytes
                        │           ↳ BlobStore.put(the request's bytes) → requestHash
                        │           ↳ BlobStore.put(the bead's bytes) → digest
                        │           ↳ BeadStore.writeBead(bead, attestation)
                        │               stages both, where no tool reads them
                        │           ↳ TrustStore.applyAttestation({
                        │               peerFingerprint, contentHash=digest,
                        │               contentType="bead/v1", scope, cert, sig,
                        │               requestHash, origins, prevPeerRef, nowMs,
                        │               beadId (cloister-dea77c)
                        │             })
                        │             ↳ the store links the row to the peer's
                        │                last one as it writes it
                        │             ↳ a row the chain does not take waits in
                        │                pending_attestations; TrustStore's
                        │                alarm retries
                        │           ↳ BeadStore shows the bead, and list and
                        │              search find it from here on
                        │
                        └─ JSON-RPC result back to client
```

A few things to notice:

1. **The counter chain advances on every authenticated call.** Read
   tools too. That's what makes "silence is evidence" — a request
   that the disclosure endpoint can't show in the counter chain is
   cryptographic proof cloister admitted it off-record. See
   [ADR-0007](docs/adr/0007-interlace-substrate.md).

2. **The attestation chain advances on every write of a bead.**
   `bead_create` writes one row, of the bead. A call of another tool that
   writes one, rosary's among them, writes two: what was asked, before the
   tool is asked, and what was answered, before the client is
   ([`src/routes/attested-call.ts`](src/routes/attested-call.ts)). See the
   smoke at
   [`test/security/disclosure-attestation-smoke.test.ts`](test/security/disclosure-attestation-smoke.test.ts).

3. **Verify it yourself.** After running the smoke `bead_create`,
   `GET /interlace/peers/<actor_fp>` returns the JSONL stream with a
   `header` line, a `lease_counter` record for the lease-counter advance, AND
   an `attestation` record whose `content_hash` matches the BlobStore
   digest of the canonical bytes, with the request its lease signed
   (`request_b64`). A third party with the cluster's
   master pubkey checks each record's signature over that request
   ([interlace-spec 0.2.0-draft `DISCLOSURE.md`](interlace-spec/0.2.0-draft/DISCLOSURE.md) §5).

4. **With the gate off, none of this runs.** It is off only in dev mode
   with no authority: `CLOISTER_MODE=dev`, and neither `DEV_CA_MASTER` nor
   `INTERLACE_ROOT_PUBKEY` ([ADR-0053](docs/adr/0053-lease-gate-authority-resolution.md)).
   No lease means no peer fingerprint, no attestation, no §13.2 promise to
   defend. It then serves the programs that reach it by one of its names, and
   the web pages `ALLOWED_ORIGINS` names. Every other configuration enforces,
   and one with no authority refuses every call (`-32005`), so unsetting
   `INTERLACE_ROOT_PUBKEY` turns nothing off. Production sets it.

If any of those steps don't show up when you exercise the gate-on
path, that's a bug. The threat model
[`docs/security/threat-model.md`](docs/security/threat-model.md) is
the contract; the disclosure endpoint is how a peer or auditor
verifies cloister kept it.

## 12. Reference — adding a new MCP-fronted service

This and §13 are reference material, not part of the setup walkthrough
above. Skip until you actually want to extend the route table.

---



Cloister's route table is declared in [`cluster.toml`](cluster.toml) at
the repo root, as `[[routes]]` tables. `cloister cluster generate`
(`task cluster:toml`) writes it to `gateway/gateway.json`, the gateway's
declaration, which the gateway reads when it starts
([ADR-0090](docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)).
To add a service (`rsry_*`, `mache_*`, `crumb_*`, …):

1. If the service publishes a `server.json`, declare it as an input and
   let cloister derive its backends:

   ```toml
   [inputs.rosary]
   ref            = "github://agentic-research/rosary/server.json@<commit>"
   version        = "0.8.1"
   urlBinding     = "ROSARY_MCP_URL"
   serviceBinding = "ROSARY_BUNDLE"
   ```

   `task cluster:resolve` pins it in `cluster.lock.toml` and writes one
   `[[generatedBackends]]` row for each tool group its `server.json`
   declares. One that declares none gets one row, and its tools are listed
   under the input's name
   ([authoring-server-json.md](docs/integration/authoring-server-json.md)).
   `task cluster:toml` adds each row to the `/mcp` route as an `mcpProxy`
   backend. A generated backend replaces one of the same name declared by
   hand, with a warning.
2. Otherwise declare the backend by hand, in the `/mcp` route. Decide the
   *kind* ([backend-kinds.md](docs/reference/backend-kinds.md) has the
   table). The example below declares one for `crumb`, an MCP server over
   HTTP that publishes no `server.json`:
   - **`durableObject`** — local DO-backed, like `bead_*`
   - **`mcpProxy`** — an MCP server over HTTP, reached through a URL
     binding or a service binding or, where it asks for a token, through the
     vault (step 3). Two flavors via spec flags:
     - `dynamicTools = true` (ADR-0006) derives the catalog from the
       upstream's `tools/list` and caches it. No hand-written schemas.
       Pair with `stripPrefix` to namespace bare upstream names (e.g.
       `get_overview` → `mache_get_overview`), or name the upstream's tools
       in `claims` when they share no prefix.
     - `requiresSession = true` performs the MCP Streamable HTTP
       `initialize` handshake and propagates `Mcp-Session-Id` on every
       request. Required for `mark3labs/mcp-go` upstreams (mache, rsry).
       Leave false for genuinely stateless upstreams (LLO daemon).
   - **`serviceBinding`** — another workerd Worker exposed as a `Fetcher`
   - **`leylineNet`** — capnp ToolCall/ToolResult over loopback HTTP to
     `cloister-companion`; companion handles the network hop with full
     leyline-net wire (signed Manifest + AEAD + handshake). Use when the
     upstream is on a different host or wants stateful authenticated
     sessions. Requires a running cloister-companion, which the backend
     names ([how](docs/tenants/notme-proxy-mcp.md#declaration)). See ADR-0005.

   ```toml
   [[routes.mcp.backends]]
   name          = "crumb"
   handlesPrefix = "crumb_"
   kind          = "mcpProxy"

   [routes.mcp.backends.mcpProxy]
   serviceBinding  = "CRUMB_MCP"
   urlBinding      = "CRUMB_MCP_URL"
   dynamicTools    = true
   stripPrefix     = "crumb_"
   requiresSession = true
   ```

3. Give the backend its peer on both deployment paths. Each path reaches a
   peer its own way, and declares its own binding:
   - **Under workerd** (the image every placement runs), the backend reaches
     its peer through the binding its `serviceBinding` names, at the address
     the placement gives on workerd's command line. That binding wins when it
     is bound.
     - When the peer is a bundle, declare a `[[connections]]` row from
       `cloister-router` to the peer's port, and an env row on
       `cloister-router` (`[[bundles.external.env]]`) that names the binding
       and the connection, as [`cluster.toml`](cluster.toml) does for
       `ROSARY_BUNDLE`. `task cluster:toml` writes the binding into the
       gateway's config, `gateway/config.capnp`
       ([ADR-0075](docs/adr/0075-one-graph.md) §14,
       [ADR-0090](docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)
       §2), so `config.capnp`, its template, declares it nowhere.
     - When the peer is not a bundle, declare its input with no bundle to
       run in (no `tenancy.host`, and no bundle of its name), as
       [`cluster.toml`](cluster.toml) declares `canonical-hours`. The
       input's `serviceBinding` names the binding, and `task cluster:toml`
       writes it and an external service named for the Worker and the
       binding (`cloister.CANONICAL_HOURS_MCP`), so `config.capnp` declares
       neither ([ADR-0075](docs/adr/0075-one-graph.md) §17). No placement
       knows where such a peer listens, so each leaves it unwired, at
       `127.0.0.1:0`; a run on this host gives it (`dev/serve-local.mjs`).

     `task cluster:toml` refuses a backend whose `serviceBinding` neither
     gives, and names what is missing
     ([ADR-0090](docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)
     §8).

     Inv 16 (`lint/bundle-isolation.mjs`) holds both: each input's
     `serviceBinding` is bound, a generated binding is declared nowhere by
     hand, each other binding to an external service is listed in its
     bundle's `holdsCredential`, and no text binding in the gateway's config
     is an http(s) URL.
   - **On Cloudflare**, the backend reaches its peer through the URL its
     `urlBinding` names, set in `wrangler.toml`'s `[vars]`.
   - **Through the vault, on either path**, for an MCP server outside the
     cluster that asks for a token. The backend names a vault service in place
     of the two bindings, and the vault makes each of its requests with the
     token in it, so the harness never holds the token
     ([ADR-0092](docs/adr/0092-a-backends-credential-is-the-vaults.md)):

     ```toml
     [[gateway.vaultProxyServices]]
     name               = "tickets"
     upstreamBaseUrl    = "https://mcp.tickets.example/mcp"
     credentialBinding  = "TICKETS_TOKEN"
     injection          = "authorizationBearer"
     rateLimitPerMinute = 60

     [[routes.mcp.backends]]
     name          = "tickets"
     handlesPrefix = "tickets_"
     kind          = "mcpProxy"

     [routes.mcp.backends.mcpProxy]
     vaultService = "tickets"
     dynamicTools = true
     stripPrefix  = "tickets_"
     ```

     Where the server publishes a `server.json`, declare its input in place of
     the backend. The input names the service, and each backend it brings is
     reached through it:

     ```toml
     [inputs.tickets]
     ref          = "https://mcp.tickets.example/server.json"
     vaultService = "tickets"
     ```

     - `upstreamBaseUrl` is the server's MCP URL. Each request is POSTed to it
       as you write it, with nothing appended. The URL a `server.json` gives is
       not read: where your token goes is yours to say.
     - The token is the service's key: give it to the gateway, and the
       gateway's bundle its way out, as [§10](#a-vault-services-key) says.
     - Leave `defaultAllowedSubs` out. It lists the peers that may call the
       server themselves, by `/vault/proxy/tickets`, and the tools need none.
     - `rateLimitPerMinute` holds each peer's calls and, apart from them, the
       gateway's own listing of the tools. That takes a few requests once a
       minute, and one for each page the server lists its tools in. Keep it at 10
       or more, and higher for a server whose tools fill many pages.

   A binding the code reads by a fixed name (`env.X`) is typed in `CoreEnv`
   or `Env` (`src/core-env.ts`, `src/types.ts`), and is declared on both
   paths, as the kind the code reads it as, or listed with its reason in
   `DECLARED_ASYMMETRY` (`lint/binding-parity.mjs`). A backend's
   `urlBinding` and `serviceBinding` are names the declaration gives, which
   the code reads through `bindingNamed`. Declare the `urlBinding` in
   `wrangler.toml`'s `[vars]` alone, since a workerd config holds no URL;
   the `serviceBinding` is bound under workerd as above.
   `lint:binding-parity` holds each on the path that binds it
   ([ADR-0090](docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)
   §8).
4. Run `task cluster:toml cluster:ts`. `cluster:toml` writes the gateway's
   directory, `gateway/` (its declaration, `gateway.json`, and its workerd
   config, `config.capnp`), only once the gateway's own reader accepts the
   declaration (`readGatewayDeclaration`, `src/manifest/declaration.ts`), so
   it refuses what the gateway would refuse when it starts: a route the
   routes before it answer in full, two backends that can list one tool
   name, a tool outside its backend's prefix, a tool with no input schema.
   `src/manifest/check.ts` holds the full set. `cluster:ts` regenerates
   `src/generated/cluster.ts`, which this repository's rails read. Commit
   every file they change, and `cluster.lock.toml` if you resolved.
5. Tests: the integration suite in `test/mcp.test.ts` already exercises the
   `tools/list` aggregation, so a new backend appears automatically. Add
   per-backend tests in `test/manifest/` if the wire-shape needs explicit
   coverage.

A backend whose tools are all declared answers a call of those alone, and
its `handlesPrefix`, which may be empty, names them: each declared tool
starts with it. A `dynamicTools` backend lists its upstream's tools, each
under its `stripPrefix` followed by the upstream's name, and answers a call
of those it lists: the ones its `claims` names or, with none, each whose
listed name starts with its prefix. One with no prefix names its tools in
`claims`, as the LLO groups with no shared prefix (`lifecycle`, `sql`, …)
do. No two backends of a route may be able to list one name, whatever their
prefixes.

## 13. Reference — adding a new HTTP route (not MCP)

Implement `EdgeRoute` in `src/routes/`, register it in
`src/manifest/runtime.ts` if you want it manifest-driven, or for a
one-off path tweak just declare it as a `[[routes]]` table in
`cluster.toml` under one of the existing route kinds (`health`,
`serviceBindingProxy`, `httpProxy`). An `httpProxy` route reaches its
upstream through a URL var, which a workerd config does not hold, so it runs
on Cloudflare alone: `cloister cluster generate` refuses one where it renders
the gateway's workerd config
([ADR-0090](docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md) §8).
The var, which `urlBinding` names, holds an `http` or `https` URL with no
username, password, query or fragment. A request is made at that URL with the
client's path and query beneath it, once the route's `stripPrefix` (its path,
a path above it, or empty) is taken off: with `https://api.example/v1` in the
var, a route at `/proxy` that strips `/proxy` sends `/proxy/users?page=2` to
`https://api.example/v1/users?page=2`
([ADR-0002](docs/adr/0002-edge-router-protocol-agnostic-backends.md), amended
2026-12-25).

## 14. Where to go from here

Three directions, depending on what you came for.

**If you want to understand why the substrate is shaped this way** —
the ADR sequence reads as one argument:
[ADR-0001](docs/adr/0001-workerd-mcp-gateway.md) (why workerd at all) →
[ADR-0002](docs/adr/0002-edge-router-protocol-agnostic-backends.md)
(edge router, not MCP gateway; workerd's service bindings replace
Istio-style mTLS) →
[ADR-0004](docs/adr/0004-capnp-manifest.md) (capnp as the
registration format) →
[ADR-0007](docs/adr/0007-interlace-substrate.md) (Signet leases +
attestation chains + `.well-known/` discovery) →
[ADR-0011](docs/adr/0011-hypervisor-bundle-boundary.md) +
[ADR-0012](docs/adr/0012-truststore-vs-beadstore.md) (which DO sits
where) →
[ADR-0013](docs/adr/0013-slice-grant-enforcement.md) (V8 isolate +
service-binding-as-syscall is the slice-grant enforcement).
[ADR-0003](docs/adr/0003-content-addressed-bead-store.md) +
[ADR-0009](docs/adr/0009-compute-substrate-portability.md) round
out the storage + deployment shape.

**If you're building against the wire** —
[`interlace-spec/0.1.0/`](interlace-spec/0.1.0/README.md) is the
vendor-neutral protocol spec with test vectors + a Python reference
implementation. If your impl reaches the same digests as the
conformance suite, you're conformant; if it diverges, see
[threat-model §7.7](docs/security/threat-model.md) for the
"silently-wrong" failure modes implementors hit.

**If you want to wire a client to it** —
[`docs/integration/mcp-client.md`](docs/integration/mcp-client.md) is the
one-stop reference: which URL to point each MCP client at (Claude Code,
Cursor, raw curl), the lease every call carries, and the most common
failure modes with fixes.

**If you're operating it** —
[`docs/deployment/cluster-in-a-pod.md`](docs/deployment/cluster-in-a-pod.md)
covers the deployment targets: `task cluster:dev` on your own machine,
compose (podman or docker) and Kubernetes;
[`docs/security/threat-model.md`](docs/security/threat-model.md) is
what this surface defends against and where the open gaps are; the
[`docs/perf/`](docs/perf/) docs have measured per-step latency on
each substrate seam (lease pipeline, tools-call dispatch, TrustStore
under contention, disclosure endpoint, cold-start) so you know the
overhead bound before deploying.
