---
title: "ADR-0083: Every placement runs images by digest, resolved for you"
status: Accepted (2026-11-21)
date: 2026-11-21
tags: [images, content-addressing, compose, kubernetes, lock, dev-experience]
tracking-bead: cloister-ca2582
relates_to:
  - 0026-tool-composition-model.md
  - 0038-derive-bundle-image-from-packages.md
  - 0041-image-publish-contract.md
  - 0078-needs-are-declared-once-every-placement-provides-them.md
  - 0081-cloister-is-a-core-drivers-and-features.md
external_refs:
  - https://carvel.dev/kbld/
  - https://ko.build/
---

# ADR-0083: Every placement runs images by digest, resolved for you

## Status

Accepted (2026-11-21). The owner asked for correctness and developer experience
together: every image runs by content address, and nobody types a digest or
runs an extra step to get there. The design is the implementer's.

## Context

ADR-0081's first guarantee is that a bundle runs only what its declaration
pins, by content address. Mapping guarantees to tests found that only the
microVM placement keeps it:

| Placement | What it runs |
|---|---|
| microVM | The rootfs by digest, recorded by `runtime import`; a mutable tag is refused |
| compose | A lock-pinned digest only for an image derived from an input. An operator's `image = "cloister:0.1.0"` wins, unpinned |
| Kubernetes | The `image` string from `cluster.toml`, verbatim. It never reads the lock |

Every shipped configuration and recipe names its images by tag. Several are
local builds (`task image` builds `cloister:0.1.0` with apko). Inputs are
already pinned by `cluster resolve`, which probes the registry
(`probeOciDigest`) and records `identifier@sha256:…` in `cluster.lock.toml`.

Two constraints shape the answer:

- **Committed renders must be deterministic.** `cluster.compose.yaml` is
  generated, committed, and regenerated in CI by `cluster:emit:check-drift`.
  It can only hold facts that are themselves committed. A local build's
  digest is a fact about one machine, at one moment.
- **A bare name is not a registry reference.** Docker reads `cloister:0.1.0`
  as Docker Hub's `library/cloister`, an image anyone could publish. Resolving
  a bare name against a registry would let a stranger's image take its place.

## Decision

### 1. One image resolution, for every placement

`cli/lib/oci-artifact.mjs` resolves a bundle's image the same way for compose
and Kubernetes. The microVM placement already runs from the lock. In order:

1. An image the declaration writes with a digest is used as written.
2. Otherwise, the lock's pin for it is used. That covers an input's pin and,
   with §2, an operator's image.
3. Otherwise, the image is unpinned.

A pinned image is written `name:tag@sha256:…`. Docker and Kubernetes run the
digest, and the tag stays readable.

> **Amended 2026-12-09.** The microVM placement ran from the lock, but it did
> not run this image: it read an input named after the bundle. It now reads
> the same decision. See the amendment at the end.

### 2. `cluster resolve` pins operator images too

`cluster resolve` already pins inputs. It now also pins every operator image
that names a registry and is not written by digest, through the same
`probeOciDigest`, into `[[images]]` rows of `cluster.lock.toml`. Docker's rules
decide what a reference means:

- It names a registry only if its first component contains a `.` or a `:`, or
  is `localhost`. A bare name is never looked up in any registry.
- One with no tag means `latest`, the tag that moves most.
- `docker.io` is asked at `registry-1.docker.io`, where Docker asks, with a
  one-component name under `library/`.

> **Amended 2026-12-22.** Docker also reads a first component that holds an
> uppercase letter as a registry, and refuses a reference its grammar does
> not write. A reference is now read by that grammar wherever it is read, and
> its digest is sha256 ("a reference is read as Docker reads it", below).
> Every command reads the lock through one function, which holds each image
> row to that grammar and names a row it refuses ("the lock is read one way",
> below).

An image the registry does not resolve is refused by name, as an input's is
(ADR-0041). The probe asks anonymously, as it does for inputs, so a private
image is written by digest until the probe reads registry credentials.

### 3. A committed render shows what it does not pin

The compose file and the Kubernetes manifests are rendered from committed
facts: a digest the declaration writes, or the lock's pin. An unpinned image
keeps its declared reference, and the file's header names it as unpinned,
with the fix. The render stays deterministic, so the drift check holds.

### 4. A run resolves at the moment of use

The command that starts a run resolves every image it is about to start:

- the lock's pin, as in §1;
- for a local build, the local Docker daemon's digest at that moment.

It refuses, by name, an image it cannot resolve. It records the digests it
started, so correctness does not depend on a tag standing still. For compose,
that command is `cloister cluster up`. A developer rebuilds an image and runs
`cluster up` as before, and the new digest is what runs. `cluster up` prints
the change when the digest has moved.

For compose, it works like this (`cli/lib/cluster/compose-up.mjs`):

- **The committed file runs as it is, with one override.** The override names
  each service's image by its content address and records it on the
  container. The run's directory holds it, and the run's end removes it. The
  committed file comes first, so the cluster root stays the project directory,
  and relative paths and `.env` keep their meaning. Every compose
  implementation merges `-f` files. *Amended 2026-12-30:* the compose is Docker
  Compose, by podman or docker, and nerdctl is an engine no longer
  ([ADR-0009](0009-compute-substrate-portability.md)).
- **Images are resolved through the engine compose drives** (docker, podman or
  nerdctl):
  - an image written by digest runs as written;
  - any other image the engine holds runs by its image ID, under a tag made
    from the ID (`cloister:sha256-<hex>`), so a rebuild while compose starts
    cannot change what runs. ko (`ko.local/…:<digest>`) and Tilt
    (`:tilt-<hash>`) tag local builds the same way. The ID is a content
    address in docker's classic image store and in its containerd store. In
    the containerd store a local build also carries a repository digest, so
    "use the repository digest when there is one" would treat a local build
    as a pulled image in one store and not in the other. One rule serves
    both.
- **Only cloister pulls, and only what is safe to pull.** The emitter writes
  `pull_policy: never`, so compose pulls nothing. Cloister pulls an image
  written by digest by that digest alone. It pulls an image that names a
  registry by its tag, with the engine's own credentials, and then runs it by
  its image ID, as it runs one already held. A bare name is never pulled. That closes, at run
  time, the hole the Context names: compose would fetch Docker Hub's
  `library/<name>` for a local build that is missing.
- **It refuses before it changes anything.** Every image is inspected first. A
  bare name the engine does not hold is refused by name, and then nothing is
  pulled, tagged or started.
- **The record lives on the container, so `up` keeps no state file.** Labels
  hold it: `cloister.image` (the image as the compose file names it),
  `cloister.image.digest` (the content address that ran) and
  `cloister.image.by` (`pinned` or `id`). Neither value changes between runs
  of the same image, so the record never makes compose recreate a container.
  The next `up` reads
  them back to print what moved. It then removes the tag the previous local
  build ran under, so rebuilds do not pile up images that
  `docker image prune` would keep.
  *Amended 2027-01-01:* the gateway's container has one more,
  `cloister.gateway.digest`, of what it serves. Compose does make the gateway
  anew once that has changed
  ([ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md) §4).

### 5. `--locked` makes the lock authoritative

With `--locked`, a run starts only a digest the declaration writes or the lock
pins, and refuses the rest by name before anything starts or is written:

- **compose** (`cluster up --locked`): an image with no digest, and a committed
  `cluster.compose.yaml` whose images are not what cluster.toml and
  cluster.lock.toml render. The second is the lock out of date with the
  declaration.
- **Kubernetes** (`cluster k8s --locked`): a container whose image has no
  digest, or runs a digest other than the lock's pin for its bundle. Lowering
  never overwrites a manifest, so one lowered before its image was pinned is
  caught here. *Amended 2026-12-31:* an image that a pod has as a volume is held
  in the same way
  ([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md)
  §12).
  *Amended 2027-01-01:* the container that is the bundle is held to its bundle's
  digest without `--locked` too, whatever registry each names
  ([ADR-0074](0074-the-graph-is-derived-cluster-toml-holds-intent.md) §4).
- **microVM**: it already runs only the rootfs the lock records, by digest.
- **a plan** (`inspect --env <name> --locked`, added 2026-12-09): a workload
  whose image is not the digest the declaration writes or the lock pins for
  its bundle.

CI uses it. The kind jobs run `cluster resolve`, then `cluster lower`, then
`cluster k8s --locked`, and the compose e2e checks both a refusal and a locked
start. This is the split Cargo (`--locked`), npm (`ci`) and Nix flakes draw
between a development loop that updates the lock and a build that must not.

> **Amended 2026-11-22.** As accepted, §5 also refused "a tag that now resolves
> to a different digest than the lock records". None of the prior art it cites
> does that. Each refuses only a lock that would have to change to cover the
> declaration, and none asks the registry what a tag names today. A locked run
> that did would depend on the registry's current state, which is what pinning
> removes. Whether a pinned tag has moved is `cluster resolve`'s question, and
> the lock it rewrites is a reviewed change.

> **Amended 2026-12-09.** §5 named the placements cloister starts. A
> Kubernetes, Knative or Cloud Run workload that a plan describes is applied
> by Terraform, and cloister reads it with `inspect`, which had no locked
> mode. With `--env` it took the same reference on both sides as evidence
> when neither pinned a digest (`image (by reference: no digest)`), an image
> a locked run refuses. `inspect --env <name> --locked` holds each workload's
> image as a locked run holds what it starts. The digest the declaration
> writes or the lock pins for the bundle is evidence. Any other image is
> contradicted: another digest, an image with no digest (the same tag
> included), or a bundle whose image nothing pins. `--fail-on contradicted`,
> which the plan-check Action fails on by default, exits 3 on one, and the
> Action takes `locked: true`. An image the plan does not show stays
> unknown, as it does unlocked: one the mapping does not read, or one the
> plan knows only after apply. Nothing was read to hold or refuse, and
> `--fail-on unknown` refuses it. `--locked` needs `--env` and a
> cluster.toml, since images are compared for one environment, and
> `--draft`, which writes a cluster.toml, refuses it. The report and its
> JSON (`InspectReport.locked`) say whether the check was locked.
> `cli/test/facts/values.test.mjs` holds each case for a Cloud Run
> workload, `cli/test/facts/fail-on.test.mjs` a Kubernetes plan through the
> command and its exit, `cli/test/facts/kubernetes-manifest.test.mjs` a
> Knative Service, and the `plan-check-action` CI job the Action.
> `lint/guarantees.mjs` cites them where it listed the gap.

> **Amended again 2026-12-09.** The second compose refusal is no longer
> `--locked`'s alone. Every `cluster up` without `--env` refuses, before it
> asks the engine anything, a `cluster.compose.yaml` that is not what
> `cloister cluster generate` would write now, from cluster.toml, the lock
> and this machine's `CLOISTER_DO_BIND` (ADR-0087, amended the same day). A
> lock that has moved since the file was written makes it one, so the lock
> out of date with the declaration is refused on every run, by the whole
> file rather than each service's image. For compose, `--locked` keeps the
> first refusal alone: an image with no digest.

## Consequences

- An operator image by tag on a registry is pinned the next time
  `cluster resolve` runs. Compose then runs it by digest.
- A manifest `cluster lower` writes carries the same pins compose does.
  Lowering never overwrites a manifest, so one lowered before its image was
  pinned keeps its tag until the operator updates it. Under §5,
  `cluster k8s --locked` refuses a manifest whose image is neither written by
  digest nor the lock's pin.
- A local build is content-addressed when it runs, not when it is declared.
  The declaration says which image. The run records which bytes.
- The work lands in this order:
  - §1–§3 first: they need no Docker daemon, and the unit tests and CI's
    drift check cover them;
  - §4 next, since it needs a daemon, which CI's compose job has;
  - §5 last, once CI can run `--locked` against a fully pinned configuration.
  All five have landed.
- A Kubernetes cluster pulls from a registry, so §4's local resolution covers
  compose first.
- Two things are open:
  - reading registry credentials the way Docker does (its config file and
    credential helpers), for inputs and operator images alike;
  - naming an image loaded into kind, which has no registry digest. That is
    settled with §4.

## Alternatives considered

- **Refuse every tag.** That is correct, but every rebuild would mean editing
  a digest by hand, so the configuration would not be usable.
- **Record local digests in the committed lock.** Every build would change a
  committed file with a fact about one machine, and the drift check could not
  hold.
- **Resolve bare names against Docker Hub.** That is what Docker does, and it
  is how a stranger's image takes the place of a local one.
- **Leave compose bundles to `docker compose up`.** Then the run is outside
  cloister, and nothing resolves or records what it starts.
- **Run a local build by its bare image ID** (`image: sha256:…`). Docker
  accepts it, but not every engine compose can drive is known to, and
  `docker ps` would show an ID where the image's name was. Every engine runs a
  tag.
- **Keep the record in a state file.** It would disagree with the containers
  the moment someone ran compose by hand. Labels are on the thing that runs.

## Amendment 2026-12-09 — the microVM placement runs the image every placement runs

§1 said one resolution serves compose and Kubernetes, and that the microVM
placement already ran from the lock. It did run from the lock, but it did not
run the same image.

### What was there

| Placement | Which image | Read by |
|---|---|---|
| compose | The operator's `[bundles.external] image`, else the image a multi-image producer names for the bundle, else the one image the inputs that run in it name | `resolveBundleImage` |
| Kubernetes | The image in the manifest a bundle names. `cluster lower` writes it from the operator's image, and `cluster k8s --locked` holds it to that image's pin | `pinnedImage` |
| microVM | The image pinned at `[inputs.<bundle>.oci]`: an input named after the bundle, whatever the bundle declares | `lockedPin` |

Three things followed:

- A bundle that declared an image and also had an input of its own name could
  run one image under compose and another as a microVM.
- A bundle whose image came from an input with another name (`tenancy.host`,
  [ADR-0089](0089-workerd-is-a-runtime-inside-a-placed-bundle.md) §5) had no
  microVM pin at all.
- The microVM demo's lock wrote each local build at `[inputs.<bundle>.oci]`
  by hand, with no input declared, because that was where the placement
  looked.

Nothing in the lock said that the demo's rows were local builds, so
`runtime import --bundle` without `--layout` asked Docker Hub for them. LLO's
importer reads a name with no registry as Docker Hub's, as Docker does, and
verifies every byte it fetches against the pinned digest
(`ley-line-open:rs/ll-open/runtime/src/artifacts/registry.rs`). No other image
could run, but the pull failed where it should have said to import the build
from its layout.

### Decision

1. **One decision.** `bundleImageSource` (`cli/lib/oci-artifact.mjs`)
   returns the image a bundle runs and what decided it, in this order:
   - the operator's image;
   - else the image a producer names for the bundle;
   - else the one image the inputs that run in the bundle name. They name one
     image, so any of them pins the same bytes. The first of them by name is
     the one whose row records what a placement derives from it.

   Compose and Kubernetes run its reference. Compose writes it as before
   (`resolveBundleImage`). `decidedImage` reads the decision from
   `cluster.toml` and its lock for every reader that has the two:
   - `cluster lower` writes the reference into a workload's manifest, and
     refuses a bundle that nothing gives an image;
   - `cluster k8s --locked` refuses a manifest that runs the image by another
     digest;
   - `inspect` compares a workload's image with it.

   The microVM placement reads the pin, and the rootfs rows, on the lock row
   that decided the image (`lockedPin`, `cli/lib/runtime/rootfs-lock.mjs`):

   | Decided by | Lock row | Pulled from a registry |
   |---|---|---|
   | An operator's image that names a registry, or one written by digest | `[[images]]`, keyed by the reference declared | Yes |
   | An operator's image with neither: a local build | `[[localBuilds]]`, keyed by the reference declared | Never |
   | A producer's image for the bundle | `[[inputs.<input>.ociBundles]]` | Yes |
   | The image the inputs that run in the bundle name | `[inputs.<input>.oci]` | Yes |

   An image is pulled by the row's digest (decision 6).

2. **The rootfs rows belong to the image.** They are recorded on the row that
   pins it, so two bundles that run one image run one rootfs.
3. **`[[localBuilds]]` records a local build for the microVM placement
   only.** A local build is what §2 and §4 call a bare name: a reference with
   no registry and no digest written. The rootfs is imported from the build's
   OCI layout, so the lock says which build. The operator records the digest
   of the build to run, the layout's manifest digest, and a missing row is
   refused with the line to write. Compose and Kubernetes never read the
   table: §4 resolves a local build when it runs, and §3's renders do not
   change.

   The Alternatives below reject recording local digests in the committed
   lock, because a build's digest is a fact about one machine. That still
   holds. Whether a lock that records one is committed is the operator's
   call. The dolt-grpc-demo commits its locks because its builds reproduce,
   which `task demo:images:check` holds by building from a clean export.
4. **`cluster resolve` records every operator image written by digest.** It
   is recorded in `[[images]]` at the digest written, whether or not the
   reference names a registry, and no registry is asked. As accepted, §2
   pinned only an image written by tag. The row is where the image's rootfs is
   recorded. A row that records a digest other than the one the reference
   writes is refused, because the declaration's digest is what runs.
5. **Every command that rewrites the lock keeps the declared images' rows.**
   `writeLockfile` takes the `cluster.toml` the lock is for. For each image
   it still declares, it keeps one `[[images]]` or `[[localBuilds]]` row:
   - the row the writer derived, carrying the previous row's rootfs rows
     while the digest holds (`carryDerived`);
   - else the previous row as it was.

   A row for an image no bundle declares is dropped. Before this, `cloister
   add`, which resolves inputs only, rewrote the lock without `[[images]]`.
   No writer can re-derive a local build.
6. **The microVM placement pulls what compose pulls (§4).** `runtime import
   --bundle` without `--layout` pulls a pin by its digest, as
   `[registry/]repository@digest`. A name with no registry is Docker Hub's, as
   Docker reads it. LLO's importer reads it the same way and verifies every
   byte against the digest, so no other image can take its place. A local
   build is never pulled: the command refuses it and says to import it from
   its layout. A tag is still resolved only against a registry the reference
   names (§2). So the published demo names its Dolt image
   `docker.io/dolthub/dolt-sql-server:1.86.1`, which `cluster resolve` pins,
   and LLO's importer asks `registry-1.docker.io` for it.
7. **The launch plan names the image.** `artifact.image` is the image's name,
   its registry and repository with no tag or digest (`imageName`). It is an
   input's or producer's identifier, or the operator's reference without its
   tag. The host runtime refuses a plan without one, and so does
   `runtime plan`.

### Migration

A lock that pins a bundle's image only at `[inputs.<bundle>.oci]` is
refused, and the refusal says where the row moves: its digest and rootfs rows
go to the `[[localBuilds]]` or `[[images]]` row whose `ref` is the image the
bundle declares. Both dolt-grpc-demo locks are moved, and the rootfs digests
they record are unchanged.

(Amended 2026-12-27: such a lock has a row for an input its `cluster.toml` does
not declare, and every command refuses it for that before it asks which row
pins an image ([ADR-0026](0026-tool-composition-model.md), amended 2026-12-27).
`cluster resolve` leaves the row out, and the refusal of a local build with no
row says how its digest is recorded.)

### What holds it

- `cli/test/cluster/cluster-up.test.mjs` covers:
  - `lockedPin` for each kind of row, and each refusal;
  - the order of the decision;
  - `pullable` and `registryReference`;
  - a lock rewrite that keeps the declared rows;
  - `runtime import`, `runtime plan` and `cluster up` against the demo's own
    `cluster.toml`.
- `cli/test/cluster/image-pins.test.mjs` holds `cluster resolve` to recording
  each image written by digest, with a registry or without one, and asking no
  registry for it.
- `cli/test/cluster/demo-locks.test.mjs` holds each committed demo lock to its
  `cluster.toml`. Every microVM bundle's image is pinned on the row of the
  reference it declares, and `runtime plan` runs that row's rootfs.
- `cli/test/cluster/locked.test.mjs` covers a bundle whose image its input
  names. `cluster lower` writes the image by the lock's digest, and
  `cluster k8s --locked` refuses the manifest once the lock pins another
  digest. With nothing to give it an image, lowering refuses it.
- `cli/test/facts/values.test.mjs` holds `inspect` to the same image, by
  digest, and to naming no image when two inputs name different ones.

### Still open

- `runtime import --layout` could record the local build itself, from the
  layout's manifest digest. Today the operator writes the row, or a tool such
  as the demo's `pin-layouts.mjs` does.

## Amendment 2026-12-22 — a reference is read as Docker reads it

§2 said Docker's rules decide what a reference means. Cloister read three of
them and nothing else.

### What was there

`parseImageRef` (`cli/lib/oci-artifact.mjs`) trimmed a reference, split it at
its first `@` and at the last `:` after its last `/`, and named a registry by
a first component holding a `.` or a `:`, or reading `localhost`. It refused
nothing, and its callers trimmed what they passed it. So:

- A reference Docker refuses was read anyway: an empty component, `..`, an
  uppercase repository, a tag of 129 characters, text around it. Its parts
  went to the registry probe, and the reference went into the compose file
  and the manifests, where the engine refused it when the bundle started.
- A first component holding an uppercase letter, which Docker reads as a
  registry, was read as part of a local build's name.
- A digest was the text after the `@`. The registry probe recorded any
  `docker-content-digest` the registry sent, and `inspect` and
  `cluster k8s --locked` compared any text there as a pin.

### Decision

1. **One reading, Docker's.** `parseImageRef` reads a reference as
   `ParseNormalizedNamed` in Docker's reference package
   (`distribution/reference` v0.6.0) reads it: its grammar, a domain where the
   first component holds a `.`, a `:` or an uppercase letter, or reads
   `localhost`, a repository written in lowercase, a path of at most 255
   characters (`library/` included on Docker Hub), and a digest
   `go-digest` verifies (`sha256`, `sha384` or `sha512`, written in lowercase
   hexadecimal of the algorithm's length). It reads the reference as written,
   trimming nothing. One it refuses is thrown as an `ImageReferenceError`
   that says why; `imageRefProblem` returns the same reason without
   throwing.
2. **A digest is sha256.** The lock records sha256 digests and LLO's importer
   verifies them, so a `sha384` or `sha512` digest Docker reads is refused,
   and the refusal says so.
3. **Each reference is read where it is read, before it is used.**
   - The parser refuses an operator's image (`[bundles.external] image`),
     naming the bundle.
   - `cluster resolve` refuses an input's `packages[].oci` identifier, and
     the reference its identifier, version and digest compose, before any
     registry is asked.
   - The registry probe takes only a sha256 digest from the registry's
     answer. Any other is reported as `unreachable`, since nothing says
     which image the tag names.
   - `inspect` compares a workload's image only when it reads it, and says
     so with no value when it does not. `cluster k8s --locked` refuses a
     manifest's image it does not read, with the reason.
   - `runtime import` reads an input's identifier the same way.

### What holds it

- `cli/test/runtime/image-reference.test.mjs` holds the reading to Docker's:
  - references Docker reads, with the registry, repository, tag and digest
    each names;
  - references it refuses, each with the reason;
  - digests it reads by `sha384` and `sha512`, which cloister refuses;
  - a reference a million characters long, read in time that grows with its
    length alone.

  Where Docker's CLI is installed, the test also runs `docker pull` on each
  vector against an engine socket that does not exist. The CLI parses a
  reference before it connects, so its error says whether it read one.
- `cli/test/cluster/cluster-toml-roundtrip.test.mjs` holds the parser,
  `cli/test/cluster/resolve-inputs.test.mjs` holds `cluster resolve` and the
  probe, `cli/test/facts/values.test.mjs` holds `inspect`,
  `cli/test/cluster/locked.test.mjs` holds `cluster k8s --locked`, and
  `cli/test/cluster/cluster-up.test.mjs` holds `runtime import`.

### Still open

- `cluster.lock.toml` is read by several commands, each with its own reading,
  and some trim an identifier. A lock row Docker refuses fails the command
  that reads it, but the refusal names the reference, not the row. One
  reading of the lock, which holds each image row to this grammar and names
  the row, is the next change. (Made by the next amendment.)

## Amendment 2026-12-22 — the lock is read one way

The amendment above reads a reference as Docker reads it. The lock records
references too, and each command read it its own way.

### What was there

- Each command parsed `cluster.lock.toml` itself: `cluster generate` and the
  compose drift check through `lockPins`, and `cluster lower`,
  `cluster k8s --locked`, `inspect`, `runtime plan`, `runtime import`,
  `artifacts pull`, `lint:lockfile-drift`, `lint:bundle-isolation` and the
  demo's scripts each with a parse of its own.
- The functions that derive an image from a lock skipped a row they could
  not read. `lockedImages` skipped an `[[images]]` row with no sha256 digest,
  so the compose file ran that image by its tag. `ociPins` skipped an input's
  row with no identifier, and `ociBundleClaims` a producer's row that named no
  bundle. `ociImageRef` and `runtime import` trimmed an identifier first. So
  one command refused a row that another skipped or read trimmed.
- A regeneration (`cluster resolve`, `cloister add`) that found the previous
  lock was not TOML printed a line and wrote a lock without what the old one
  recorded: each rootfs row, and each local build's digest.

### Decision

1. **One reader.** `readLock` (`cli/lib/cluster/lockfile.mjs`) reads the
   file. No file is no lock, and text that is not TOML is refused, naming the
   file. The lock is held (`heldLock`, `cli/lib/oci-artifact.mjs`) before it
   is returned. `readLockText` reads a lock's text from elsewhere the same
   way, named by where it came from. Every command and rail above reads the
   lock through one of the two. (Amended 2026-12-27: a command that acts on
   `cluster.toml` too reads it through `clusterLock`, which holds what
   `readLock` returns to that file, and `lint:lockfile-drift` is gone:
   ADR-0026.)
2. **The rows the writers write, and no others.** `lockImageProblems` says
   why each image row is not as a writer writes one, naming its table and
   row:
   - An `[[images]]` row records an image that names a registry or writes a
     digest, and a `[[localBuilds]]` row records a local build. Each records
     the reference a bundle declares, in one row of its table, at a sha256
     digest: the one the reference writes, when it writes one.
   - An input's `oci` row, and each of its `ociBundles` rows, names the image
     by an identifier with no tag or digest, read by the grammar above. It
     records the tag as `version` and the sha256 digest as `digest`. A row
     with no digest says why (`unresolved`), and its identifier names a
     registry, since a bare name is a local build (§4).
   - Each `ociBundles` row names the bundle that runs its image, and no two
     rows name one bundle.

   `heldLock` throws with every problem it finds. Each function that derives
   an image from a lock (`lockedImages`, `ociPins`, `ociBundleClaims`,
   `decidedImage`) holds the lock again, whoever parsed it, and none skips or
   trims a row. What a driver records on a row (`rootfs`) is still the
   driver's to read.
3. **A regeneration reads the old lock as written.** `previousLock` parses
   the lock a writer replaces and does not hold it, since writing a row again
   is how a bad row is replaced. A lock that is not TOML is refused, since
   what it records would be lost. `writeLockfile` reads the text it would
   write as every command will. A carried row that no command reads is
   refused by name, and the old lock is left as it was.

### What holds it

- `cli/test/cluster/lock-reading.test.mjs` holds:
  - each rule, with the line a reader prints for a row that breaks it, and
    the rows each writer writes, which are read;
  - `readLock`, `readLockText`, `previousLock` and `writeLockfile`, each
    refusal naming its file;
  - every tracked `cluster.lock.toml`, which is read;
  - every command that reads the lock, given one bad row: `cluster generate`,
    `lower`, `k8s --locked`, `up` on compose and on a microVM, `inspect`,
    `runtime plan`, `runtime import`, `artifacts pull` and
    `lint:lockfile-drift`. Each prints the same refusal, changes no file, and
    starts nothing.
- `lint:structured-parse` refuses a parse of a file the program names
  `cluster.lock.toml` anywhere but `cli/lib/cluster/lockfile.mjs`, a test's
  included (`READERS`, `lint/structured-parse.mjs`), and a row whose reader
  parses no such file. It follows each read to where its text is parsed, by
  `smol-toml`, the `yaml` package or `JSON.parse`, through every function and
  module the text passes.

### Still open

- The lock's rows are not declared in a schema, so a key no writer writes
  is read as nothing. Declaring them in capnp, read strictly as
  `cluster.toml` is, would refuse one by name. (Made by the next amendment.)

## Amendment 2026-12-22 — the lock's rows are declared

The amendment above reads the lock one way. What it read was still a shape no
schema stated.

### What was there

- The rows were checked by hand (`lockImageProblems`): each image row's
  table, reference and digest. A key no writer writes was read as nothing,
  so a misspelled key was a row without it, and a value of another type was
  refused only where a rule happened to read it.
- `cluster generate` read each `[[generated_backends]]` row strictly, by
  `struct GeneratedBackend`, which did not declare the `kind` and
  `socketPath` the resolver writes for an input reached at a unix socket. So
  generate refused that row.
- A lock named its format (`schema = "cloister/lockfile/v1"`), and nothing
  read the name: a lock with none, or another, was read the same way, and so
  was an empty text. Its writer put a note in a key, `_comment`, and two
  names had an underscore no capnp field is named with, `generated_backends`
  and each input's `fetched_from`.
- The rootfs record an import wrote before cloister-1c4ef5 was refused by
  code that listed its keys (`LEGACY_ROOTFS_KEYS`), and a regeneration
  carried those keys forward.

### Decision

1. **The rows are declared.** `struct ClusterLock` (`manifest/cluster.capnp`)
   declares the lock: its format, the cluster's name and version, each
   input's row (`LockedInput`, with the image it names, `ImagePin`, and a
   producer's images, `BundleImagePin`), `[[generatedBackends]]`,
   `[[images]]` and `[[localBuilds]]` (`OperatorImagePin`), and the rootfs
   rows of each image row (`RootfsRow`). The schema generated from it,
   `ClusterLockSchema`, reads the lock first: a key a struct does not define
   is refused, and a value of another type, each at its path. It reads the
   lock as capnp reads one, by the rules a cluster.toml is read by
   (`capnpShape`, `cli/lib/cluster/toml-shape.mjs`): a field the lock leaves
   out has its default, and a table it leaves out is a struct capnp has not
   set. `lockProblems` (formerly `lockImageProblems`) holds a lock of that
   shape to the rows the writers write, and `heldLock` refuses one either
   finds. They, and every reader, read the rows as the lock writes them: an
   input whose server.json names no image writes no `oci` table, and a pin
   that records a digest writes no `unresolved`.
2. **A backend row writes its kind's fields.** `struct GeneratedBackend`
   declares `kind`, `mcpProxy` or `udsForward`, and `socketPath`. The fields
   an `mcpProxy` row reads were declared before there was a second kind, and
   they stay where the rows written so far have them, so `GENERATED_KINDS`
   (`cli/lib/oci-artifact.mjs`) says which fields each kind reads: a row
   that writes another kind's field is refused, and a `udsForward` row names
   its socket as a canonical absolute path (ADR-0051 §6). A test holds the
   table's kinds to the enum and its fields to the struct's.
   `cluster generate` refuses a `udsForward` row (ADR-0051 §7).
3. **A lock names its format, and is read in it.** A lock says first which
   format it is in, `schema = "cloister/lockfile/v2"`, whose rows the struct
   declares. One that says none, an empty text included, or names another is
   refused: no reader guesses a format. A `cloister/lockfile/v1` lock is read
   as v2: its `generated_backends` and each input's `fetched_from` are read
   by v2's names, in their places, and its `_comment` is dropped. A v1 lock
   that writes a v2 name is refused, since no v1 writer wrote one.
4. **One function writes the lock's text.** `lockText`
   (`cli/lib/cluster/lockfile.mjs`) writes a lock in v2, with a TOML comment
   above the rows where v1 wrote `_comment`, and refuses a document in another
   format. `cluster resolve`, `cloister add`, `runtime import` and the demo's
   `pin-layouts.mjs` write through it, and each tracked lock is its output.
5. **The flat rootfs record is undeclared keys.** No row declares
   `rootfsImage` or `rootfsSymlinks`, or `rootfs` as one digest, so the record
   is refused as any undeclared key is, naming each, and nothing carries it.
   The record says no platform, so it is still not migrated: remove the keys
   and import again.

### What holds it

- `cli/test/cluster/lock-reading.test.mjs` holds:
  - each rule, with the line a reader prints: the schema's, by path, and the
    writers' rows, by table and row;
  - every table `ClusterLockSchema` declares, found by walking the schema,
    which refuses a key it does not define, one named for a property every
    object has included, read from a value and from a file;
  - `GENERATED_KINDS`, against the struct and its enum;
  - the format: a lock with none or another refused, a v1 lock read as v2,
    and the text `lockText` writes;
  - every tracked `cluster.lock.toml`, which is read and is `lockText`'s
    output.
- `cli/test/cluster/toml-shape.test.mjs` holds the capnp reading: each
  value of a map is read as the definition it holds, and each key is one of
  its table's own, so one named `__proto__` is carried for the schema to
  refuse.
- `cluster:zod:check-drift`: the schema the reader runs is the one
  `cluster.capnp` generates.

### Still open

- An input's `oci` and a pin's `unresolved` are written in some rows and
  not in others. capnp says whether a struct is set, and not whether an enum
  is, so the readers read either from the file as written. schema-bridge
  says both with `$Traits.optional`, but its pinned release, v0.32.0, writes
  the trait into the zod schema and not into the TypeScript type the schema
  is declared as, so the schema does not type-check. LLO's main writes it
  into both, in no release yet; a release that does lets the two fields be
  declared optional.
- A rootfs row's values beyond their types are read by the driver that
  records them (`cli/lib/runtime/rootfs-lock.mjs`): a platform's grammar, and
  one row per platform.
- A capnp integer's width is not carried into the generated schema, so
  `declaredHttpPort`, a `UInt16`, reads as any nonnegative integer. The
  generator is LLO's schema-bridge.
