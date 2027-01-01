---
title: "ADR-0081: Cloister is a core, drivers and features"
status: Accepted (2026-11-21)
date: 2026-11-21
tags: [architecture, core, drivers, features, layering, tcb, budget]
tracking-bead: cloister-ca2582
# A coarse ceiling on core's size in lines, read by lint/layers.mjs (§4). A
# tripwire, not a target: raising it is a change here that says why.
core-budget: 28000
relates_to:
  - 0002-edge-router-protocol-agnostic-backends.md
  - 0011-hypervisor-bundle-boundary.md
  - 0013-slice-grant-enforcement.md
  - 0035-cloister-llo-boundary.md
  - 0077-cli-is-declared-in-capnp.md
  - 0078-needs-are-declared-once-every-placement-provides-them.md
  - 0079-microvm-runs-go-through-llo-execution-daemon.md
  - 0080-the-host-runs-the-platform-every-bundle-is-a-guest.md
external_refs:
  - https://github.com/FileSherlock/k15
  - https://kubernetes.io/docs/concepts/architecture/cri/
---

# ADR-0081: Cloister is a core, drivers and features

## Status

Accepted (2026-11-21). The owner made two decisions: cloister's core is
separated from its features, and the gateway is not the core. The
classification, the snapshot and the correction in Context are the
implementer's.

**Amended the same day, when the import rail landed.** The rail checks which
way imports point, and it found mistakes in the first map:

- The MCP gateway's backend kinds, manifest and wires were counted as the
  workerd driver.
- The module that instantiates the gateway was counted as a driver.
- The shared logging and script-entry helpers were counted as features.

They are corrected here, in Context and in the Snapshot. The amendment also
makes three changes:

- core gains a seventh area, support;
- features may import other features;
- core's budget now lives in this file's frontmatter.

No code moves.

**Amended again when core declared its own environment.** An import of a
platform module that is one driver's own API, such as `cloudflare:workers`,
is now an import of that driver (§3).

**Amended a third time when the lock writer stopped importing the microVM
driver.** The rule that carries a driver's records across a lock regeneration
moved into core, not behind a hook (Consequences). The budget became a coarse
ceiling (§4). Lines are a proxy; what core does is checked by its guarantees
(§2) and the import rule (§3), not by managing a number line by line.

**Amended a fourth time when each guarantee was mapped to what holds it.**
§2 now says where each guarantee is checked, in core and on each placement
kind, and where it does not hold yet, each gap with the work that ends it.
`task lint` holds the map to §2's text and to checks that run
(`lint:guarantees`).

## Context

A 14 KB HTTPS server that is its own operating system (k15) prompted the
question. Its security argument is that there is almost nothing in it to
trust. Cloister's argument is a 2,078-line threat model, and nobody had
measured what it asks a deployment to trust.

The measurement (Snapshot, below) counts 52,788 lines of cloister's own
runtime code. Tests, generated files, vendored files and the lint, gen and
dev tooling are not counted. Four things stand out:

- **Core is 40% of it.** That is 21,363 lines: the declaration, authority,
  credentials, audit, confinement policy, content addressing, and the support
  code they share.
- **More than half of core lives in the worker.** 12,094 of core's lines are
  in `src/`: leases, the trust store, the vault, receipts and attestation.
  They are written as gateway code, beside the gateway's routes.
- **Every import that points outward starts in core.** There are 14 such
  imports:
  - nine core files are typed against the workerd driver's `Env`;
  - the trust store keeps the OCI registry feature's tables;
  - two core files read the MCP gateway's manifest types;
  - core's lock writer carries the microVM driver's rootfs rows.
- **The largest core file is `cli/lib/cluster/resolve-inputs.mjs`** (1,479
  lines). Pinning an input by content address is core. Its fetchers for
  GitHub, HTTPS and registries are feature-shaped.

**A correction, made before acceptance.** In the discussion, core was first
described as "the platform underneath the gateway", the host side where
ADR-0080 puts the broker and the signing helper. That cannot be right. On
Cloudflare Workers there is nothing underneath: the worker is the whole
deployment. So core is not a place. It is the code every deployment shares,
and the guarantees that code makes true. Where it runs is the driver's
choice.

## Decision

### 1. Three layers, joined only at composition roots

- **Core** is what cloister guarantees in every deployment (§2). It has seven
  areas, and an eighth is an amendment here:
  - the declaration: its schema, parser, checker, canonical form and lock;
  - authority: identity, leases and grants;
  - credentials: the vault;
  - audit: receipts and attestation;
  - confinement policy;
  - content addressing;
  - support: code core needs that carries no policy of its own. That is the
    trust surface's structured log, atomic writes, canonical paths, and
    telling a script from an import.
- **Drivers** come one per placement. Each isolates bundles its own way, and
  each meets ADR-0078's contract: provide every declared need, or refuse it
  by name. The drivers today:
  - workerd: V8 isolates and the bindings each isolate is given (ADR-0013).
    This holds the gateway's own bundles and the whole Cloudflare deployment.
  - compose.
  - microVM, through ley-line-open (ADR-0079).
  - Kubernetes and Knative.
  - Cloud Run, as Terraform for its operator to apply
    ([ADR-0070](0070-placements-and-channel-strength.md) §2, since 2027-01-01).

  *Amended 2026-12-05
  ([ADR-0089](0089-workerd-is-a-runtime-inside-a-placed-bundle.md) §6): a
  driver is one per way of running a bundle, not one per placement. Compose,
  microVM, and Kubernetes with Knative each place a process. The workerd
  driver places nothing: it runs Workers inside a process another driver
  placed, or inside Cloudflare.*
- **Features** are built on core and drivers:
  - the MCP gateway: its routes, its backend kinds, its manifest, and the
    wires its backends speak;
  - beads;
  - the OCI and MCP registries;
  - disclosure;
  - the harness launcher;
  - the plan checker;
  - skills;
  - the CLI's own surface.
- **Composition roots** are the only modules that wire layers together:
  - `src/index.ts`;
  - `src/manifest/runtime.ts`, which instantiates the gateway from its
    manifest;
  - `bin/cloister.mjs`;
  - `cli/index.mjs`.

So the gateway is not one thing. Its isolate hosting and bindings are the
workerd driver. Its routes, backends and manifest are a feature. Today it is
also where most of core happens to be written.

The prior art draws the same line:

- **Kubernetes** keeps its core ignorant of runtimes, networks and storage,
  behind CRI, CNI and CSI.
- **Proxmox** (ADR-0080) treats the router VM as a guest, not the hypervisor.
- **ley-line-open** (ADR-0035) holds the mechanism, and cloister holds the
  policy.

### 2. What core guarantees, in every deployment

These five guarantees are what core's code makes true. Drivers enforce them
at their boundary, and no feature may weaken them.

1. A bundle runs only what its declaration pins, by content address.
2. A bundle reaches only the channels its declaration grants. It is reached
   only where it declares.
3. A bundle holds no credential. Credentials are injected at a boundary
   outside it.
4. Every call across a boundary is authenticated, held to a declared scope,
   and recorded.
5. A need a placement cannot provide is refused by name, never dropped
   (ADR-0078).

**What holds each one (amended 2026-12-09 and 2026-12-26).** `GUARANTEES` in
`lint/guarantees.mjs` is the map. Core cites tests of the code every
placement shares. Each placement kind cites the tests and CI jobs that check
its driver keeps the guarantee, and lists its gaps. `lint:guarantees` refuses:

- a map whose guarantees are not these five, word for word, in this order;
- a guarantee whose core cites no test, and a placement kind with neither a
  check nor a gap;
- a cited test the gate does not run, or one that may not run to its end: it
  is registered with a modifier or option that skips it, on a condition, or
  from a list the file computes, which may hold no case, or its body or a hook
  may skip it or return early (`lint/lib/test-registrations.mjs` reads this
  with TypeScript's checker, and reports what it does not follow as not run);
- a cited CI job that may not run on a pull request into main, or whose
  failure `ci-ok` does not fail on;
- a gap whose exit names no bead, issue or ADR.

The rules for a citation are `lint/lib/evidence.mjs`'s, which
`lint:test-contract` holds the threat model's test contract to as well. Both
check that a citation names a check that runs, not that the check is right.
That is review's.

Three guarantees hold within a scope:

- Guarantee 1 is kept by a locked run. `cluster up --locked` and
  `cluster k8s --locked` refuse an image no digest pins
  ([ADR-0083](0083-every-placement-runs-images-by-digest-resolved-for-you.md)
  §5), and CI's kind and Knative jobs lower locked. A run that is not locked
  runs an image the lock does not pin, and the render's header names it.
  `inspect --env <name> --locked` holds the workloads a plan describes the
  same way (ADR-0083 §5, amended 2026-12-09).
- Guarantee 3 holds for every bundle but the gateway's host. That host runs
  the boundary that injects a credential (ADR-0082), and its configuration
  holds the platform's own keys, the receipts' signing key among them
  ([ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md)
  §5). Cloudflare and `task serve:local` give them from the environment, and
  compose from a variable of the environment it runs in, which the compose
  file names and does not hold
  ([ADR-0074](0074-the-graph-is-derived-cluster-toml-holds-intent.md) §4,
  amended 2026-12-09). Compose refuses a secret row on any other bundle.
- Guarantee 4 holds wherever the lease gate enforces. Its one opt-out,
  `CLOISTER_MODE=dev` with no authority configured
  ([ADR-0053](0053-lease-gate-authority-resolution.md)), leaves it off.
  `lint:no-dev-mode` reads each configuration this repository ships for a
  deployment by its parser (the workerd config the gateway image ships,
  `wrangler.toml`, and each cluster's bundle environments), and refuses a
  `CLOISTER_MODE` in any of them that is not the literal `prod`
  ([ADR-0042](0042-turnkey-harness-dev-run.md), amended 2026-12-09). A
  Cloudflare secret is kept outside the repository, and no rail reads it.

Most of the gaps are one boundary, the one
[ADR-0082](0082-one-credential-injection-applied-by-the-vault-as-declared.md)
names as its north star: a call between bundles is admitted by its channel and
is not authenticated per call, scoped or recorded; Kubernetes, Knative and
Cloud Run give a workload its credential; and no placement holds a bundle that
calls hosts outside the cluster to the ones it calls (`cloister-1569a0`). That a
bundle calls any is declared
([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §10,
amended 2026-12-30).

### 3. Dependencies point inward

- Core imports only core, and third-party code, ley-line-open included.
- A driver imports core and itself, but not another driver.
- Features import core, drivers and other features.
- Composition roots import anything.
- Runtime code imports no tooling, configuration or examples.
- A platform module that is one driver's own API counts as that driver.
  Importing `cloudflare:workers` is importing the workerd driver. Node's
  `node:` modules do not count: Node runs the CLI and is no placement.
- Tests are exempt.

`lint/layers.mjs` holds a committed map that assigns every tracked code file
to a layer, by path. A generated file takes the layer of the schema it is
generated from. Its rail runs in `task lint` and refuses:

- a code file the map does not classify, and a map entry that names no
  tracked file;
- an import that points outward, unless the rail's `OUTWARD` list names it;
- an `OUTWARD` entry that no longer exists, so that list only shrinks. This
  is the ratchet `cli/test/flags.test.mjs` uses for unmoved commands.

The rail reads imports with TypeScript's own pre-processor for scripts. For
Rust it reads `mod` declarations and crate paths, after removing comments and
strings. For Cap'n Proto it reads `import` statements, after removing
comments.

### 4. Core has a ceiling

Core's size in lines has a coarse ceiling, `core-budget` in this file's
frontmatter, and the rail refuses core larger than it. It is a tripwire, not
a target. Lines are a proxy for what core does, so the ceiling sits above
core's size with headroom: it catches something large landing in core, such
as a whole feature, and stays quiet otherwise. It is not lowered when core
shrinks. Raising it is a change here that says why.

**Raised from 22,000 to 23,000 on 2026-12-05.** With
[ADR-0089](0089-workerd-is-a-runtime-inside-a-placed-bundle.md)'s host link
core is 22,014 lines, fourteen over the ceiling. Since the Snapshot below,
the declaration grew from 7,316 lines to 8,679 and the rest of core shrank by
712. What the declaration gained is read by every placement: a port served
on a unix socket and the gateway's connections
([ADR-0075](0075-one-graph.md) §11 to §14), what a bundle is called and
started with in each environment
([ADR-0074](0074-the-graph-is-derived-cluster-toml-holds-intent.md) §4),
limits
([ADR-0088](0088-a-bundles-cpu-and-memory-are-declared-once-and-applied-exactly.md))
and the host link. No driver or feature moved in. The first ceiling sat 802
lines above core, and this one sits 986 above it.

**Raised from 23,000 to 24,000 on 2026-12-09.** With
[ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §4's
declared state core is 23,172 lines, 172 over the ceiling; it was 22,966
before. What the declaration gained is a need every placement reads: the
bundle's `state` field and its mirror, what a state's name may be and that
one bundle keeps it (`cli/lib/cluster/state.mjs`), and the parser's refusal
of the retired `[storage]` table, which names the line that keeps each store
that table gave. How a placement gives the state is its driver's: compose's
part is `cli/lib/cluster/compose-state.mjs`, and the launch plan's refusal is
in `cli/commands/runtime-plan.mjs`. No driver or feature moved in. This
ceiling sits 828 lines above core.

**Raised from 24,000 to 25,000 on 2026-12-09.** With each
`[[gateway.skills]]` row held to what a run reads
([ADR-0061](0061-skills-declared-and-verified.md)), core is 24,025 lines, 25
over the ceiling; it was 23,987 before, 815 lines above where the raise above
left it. Since that raise the declaration grew from 9,837 lines to 10,414:
the gateway's declaration and the config each cluster directory renders for
the gateway's host
([ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md)),
the one image decision every placement reads
([ADR-0083](0083-every-placement-runs-images-by-digest-resolved-for-you.md)),
the host port an edge is published on
([ADR-0069](0069-declared-connections.md) §2), a secret a placement gives the
gateway's host
([ADR-0074](0074-the-graph-is-derived-cluster-toml-holds-intent.md) §4), what
no process can be given, refused where it is declared, and the skill rows.
Support grew from 385 lines to 683: the binding names `CoreEnv` types, which
`lint:binding-parity` reads (ADR-0090 §8), and the YAML writer
(`cli/lib/yaml-text.mjs`, ADR-0074 §7), which moved in from compose's driver
when the Kubernetes lowering came to write YAML a process reads too. A driver
imports no other driver (§3), so code two drivers share that carries no
policy is support. Credentials shrank by 32 lines with the `file://` key
source retired ([ADR-0014](0014-pluggable-kek-source.md)). No other driver
or feature moved in. This ceiling sits 975 lines above core.

**Raised from 25,000 to 26,000 on 2026-12-22.** With the code that runs a
process in a group of its own moved into support
(`cli/lib/child-processes.mjs`), core is 25,159 lines, 159 over the
ceiling; it was 24,863 before, 838 lines above where the raise above left
it. The compose driver now runs its engine commands, and its own
`compose stop` and `compose kill`, with that code, so that a request to stop
`cloister cluster up` stops what it started
([ADR-0071](0071-who-owns-a-running-workload.md), amended 2026-12-22).
Features already did: `cloister run`, `cloister dev`, and a run of the Node
tests. A driver imports no other driver or feature (§3), so code a driver
and features share that carries no policy is support, as the YAML writer is.
The file grew from 263 lines to 284 as it moved, and the status a shell
gives a command a signal ended (`signalStatus`) added 12 lines to
`cli/lib/stop-signals.mjs`. Since the raise above, the declaration grew from
10,414 lines to 10,753: the parser reads each struct and union by the shape
the schema gives it (`cli/lib/cluster/toml-shape.mjs`) and refuses each field
a file may not write by one table (`cli/lib/cluster/withheld-fields.mjs`),
where it kept lists of its own, and shrank by 510 lines. Credentials grew
from 3,230 lines to 3,599: one rule for an upstream's base, and one place
that computes every request to an upstream and what of its answer returns
([ADR-0082](0082-one-credential-injection-applied-by-the-vault-as-declared.md)).
Support grew from 683 lines to 989 before this change: one base64 decoder
and one hex encoder in place of the gateway's copies, one way to log a caught
error, the authority each binding's requests name (`CoreEnv`), and the
signals that ask a command to stop. Authority and content addressing shrank
by 178 lines. No other driver or feature moved
in. This ceiling sits 841 lines above core.

**Raised from 26,000 to 27,000 on 2026-12-22.** With the lock read one way
([ADR-0083](0083-every-placement-runs-images-by-digest-resolved-for-you.md),
amended 2026-12-22 again), core is 26,052 lines, 52 over the ceiling; it was
25,829 before, 670 lines above where the raise above left it. Each command
that read `cluster.lock.toml` parsed it and read its rows itself. Now the
declaration's reader does (`readLock`, `cli/lib/cluster/lockfile.mjs`), and
holds each image row to the rows the lock's writers write (`heldLock`,
`cli/lib/oci-artifact.mjs`). Those two files grew by 223 lines, and the
drivers and features that read the lock shrank by 75: compose's by 16 and the
microVM's by 32. Since the raise above, the declaration grew from 10,753
lines to 11,189: an image reference read as Docker reads it, and the registry
probe, which asks once more after a failed request and reads a 401's
challenge as RFC 9110 writes one (`cli/lib/cluster/resolve-inputs.mjs`).
Support grew from 1,285 lines to 1,491: a command a signal stopped ends by
that signal (`cli/lib/child-processes.mjs`), a canonical path is written one
way, and decimal and base64 texts are read by their grammar
(`src/wire/decimal.ts`, `src/wire/base64.ts`). Audit grew from 3,554 lines to
3,598, with a malformed receipt setting refused by name. Authority shrank
from 4,464 lines to 4,452, as the lease counter came to have one writer, and
credentials by 4. No driver or feature moved in. This ceiling sits 948 lines
above core.

**Raised from 27,000 to 28,000 on 2026-12-26.** With a request known by the
key that signed it, and a certificate taken as its authority wrote it
([ADR-0007](0007-interlace-substrate.md), amended 2026-12-26), core is 27,062
lines, 62 over the ceiling; it was 26,937 before, 885 lines above where the
raise above left it. The change adds 125 lines to authority, 65 of them the
one writer of an Ed25519 certificate's bytes (`src/wire/certificate.ts`),
which the verifier and a run's authority share. Since the raise above,
authority had grown from 4,452 lines to 4,845: the scope grammar
(`src/routes/lease-scope.ts`), a lease's headers read by theirs
(`src/wire/lease-envelope.ts`), and a CA bundle held to its age, its root and
the newest accepted (`src/storage/ca-bundle-cache.ts`,
`src/storage/accepted-ca-bundles.ts`). The declaration grew from 11,412 lines
to 12,017: the lock's rows are declared (`struct ClusterLock`) and read by the
schema generated from them (`cli/lib/cluster/lockfile.mjs`), and an input's
ref and the `server.json` it names are read by their grammars
(`cli/lib/cluster/resolve-inputs.mjs`). Support grew from 1,491 lines to
1,762: a command is found on PATH in one place (`cli/lib/executable.mjs`), a
run asks whether a port is free by binding it (`cli/lib/ports.mjs`), and a
media type and a public key are each read one way (`src/wire/media-type.ts`,
`src/wire/public-key.ts`). Credentials grew by 68. Audit shrank from 3,598
lines to 3,261, with the stream signer and the receipt table nothing used
gone, and content addressing by 115. No driver or feature moved in. This
ceiling sits 938 lines above core.

What core must do is checked another way: by tests of its guarantees (§2),
and by the import rule (§3), which keeps any one driver or feature out of
core.

### 5. Nothing moves yet

Until a file moves, the map is the boundary, not the directory. A file
moves when it is next changed for a reason of its own. Moving files only to
tidy them would churn history and every open branch.

## Consequences

- "Where does this go?" has an answer before code is written. A new code file
  needs a layer to pass `task lint`. A new core file states why it is core,
  and if it grows core past its ceiling, the change raises the ceiling here.
- The outward imports are the first work:
  - core declares the environment it reads, in `src/core-env.ts`, and the
    workerd driver's `Env` extends it. Configuration and the endpoints core
    calls are typed there, never by a platform's binding types;
  - the trust store and the vault are written as Durable Object classes, and
    the lease middleware reaches the trust store through a Durable Object
    namespace. Each gets a port that core calls and the workerd driver hosts;
  - the OCI registry's tables leave the trust store;
  - core stops reading the MCP gateway's manifest types;
  - the lock writer stops importing the microVM driver. The rule that carries
    a record a driver derives from a pinned image, such as a rootfs, across a
    lock regeneration is core's: the record follows the image's digest. A
    hook the driver registered would be skipped by any writer that never
    loads the driver, which is the silent erasure the one lock writer exists
    to prevent.
- Two files hold more than one layer's code, and each will be split:
  - `src/types.ts`: the workerd driver's `Env`, beside JSON-RPC, MCP and bead
    types that belong to features;
  - `resolve-inputs.mjs`: pinning, which is core, beside fetchers, which are
    features.
- README, `docs/ARCHITECTURE.md` and CLAUDE.md still describe cloister as the
  workerd gateway. They change when the code does. CLAUDE.md points here now.

## Alternatives considered

- **Keep the gateway as core.** That makes one driver's isolation, V8
  isolates, the definition of cloister. Every other placement becomes second
  class, and the tangle measured above becomes the design.
- **Core as the host platform.** This was the first proposal. Cloudflare
  Workers has no host, so core would not exist in production.
- **Move files into `core/` directories now.** That churns history and every
  open branch. A map states the same boundary, and a rail enforces it before
  any file moves.
- **A size budget with no dependency rule.** A number with no boundary
  measures the wrong thing. The rule is what keeps features from quietly
  growing back into core.
- **A budget at core's exact size, kept there.** Tried first. Every change
  to core's size then edited this file, lowering it on a shrink and recording
  each raise. That made the number the work, rather than what core does, so
  the budget became a coarse ceiling (§4).

## Snapshot (2026-11-21)

From `task lint:layers`, with the map as corrected by the amendment. It
counts lines of tracked `.ts`, `.mjs`, `.js`, `.rs` and `.capnp` files.
Tests, generated files and `.d.ts` files are not counted, and the rows
outside cloister's runtime code (tooling, config, examples, vendored) are
not shown.

| Layer | Lines | Files |
|---|---:|---:|
| core: declaration | 7,316 | 15 |
| core: authority | 4,586 | 19 |
| core: credentials | 3,635 | 11 |
| core: audit | 3,550 | 11 |
| core: content addressing | 1,570 | 9 |
| core: confinement | 483 | 5 |
| core: support | 223 | 4 |
| **core** | **21,363** | **74** |
| driver: microVM | 5,081 | 19 |
| driver: compose | 1,179 | 4 |
| driver: Kubernetes and Knative | 1,076 | 3 |
| driver: workerd | 884 | 3 |
| **drivers** | **8,220** | **29** |
| feature: MCP gateway | 7,883 | 32 |
| feature: CLI | 4,561 | 22 |
| feature: harness | 3,546 | 9 |
| feature: plan checker | 2,581 | 11 |
| feature: registries | 1,832 | 4 |
| feature: beads | 1,158 | 4 |
| feature: disclosure | 537 | 2 |
| feature: skills | 294 | 1 |
| **features** | **22,392** | **85** |
| composition roots | 813 | 4 |

Core's lines live in `src/` 12,094, `cli/` 5,010, `manifest/` 1,673,
`vault/` 1,353 and `rs/` 1,233.
