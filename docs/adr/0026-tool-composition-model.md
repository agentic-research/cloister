---
title: "ADR-0026: Tool composition model (Nix-flakes-shaped, registry-resolved, content-addressed)"
status: Accepted (2026-12-30)
date: 2026-05-18
---

# ADR-0026 — Tool composition model (Nix-flakes-shaped, registry-resolved, content-addressed)

- **Tracking bead:** `cloister-cf7a3b` (filed alongside this ADR)
- **Pairs with:**
  - ADR-0007 (Interlace identity + receipts — provides the signing layer)
  - ADR-0009 (Compute substrate portability — declares the bundle deployment model)
  - ADR-0016 (Cloister as private MCP Registry — already speaks `server.json` server-side)
  - ADR-0024 (Credential-isolation/v1 capability — first reference impl under the substrate-as-kernel framing)
  - ADR-0025 (Bidi TOML ↔ capnp pipeline — `cluster.toml` is the operator surface this ADR extends)
  - `cloister-1b59a2` (Substrate-as-kernel framing — every capability is a v1 reference impl)

## Context

Cloister composes heterogeneous upstream tools (rosary, mache, ley-line-open,
notme, third-party MCP servers like `zen`) into a single deployment. Today
that composition is **declared by hand** in `cluster.toml`:

```toml
[[bundles]]
name = "mache"
kind = "external"
binary = "mache"
ipc_socket = "/run/mache/mache.sock"

[[wires]]
to = "mache"
binding = "MACHE_MCP"
transport = "uds"

# … plus per-tool MCP backend declarations in cloister.capnp
```

Three problems with hand-coded composition:

1. **The contract lives in the wrong repo.** When mache adds a new tool or
   changes its IPC socket, the operator's `cluster.toml` + `cloister.capnp`
   need parallel edits. Cross-repo coordination is brittle — drift is
   silent (mache renames a tool; cloister still advertises the old name)
   until traffic hits the gap.

2. **No reproducibility.** "Add rosary to my cluster" today means *which*
   rosary? Whatever's at `~/remotes/art/rosary` on the operator's laptop.
   Re-running on a CI host produces different behavior. There's no
   lockfile pinning resolved versions + integrity hashes.

3. **No portability.** A `cluster.toml` referencing `binary = "../rosary/target/release/rosary"`
   only works if the operator has rosary checked out at that exact relative
   path. Two clusters using the same tools require redundant declarations.

The substrate to fix this **already exists in tree**:

- **MCP Registry endpoint** (ADR-0016) — cloister serves `server.json` per the
  MCP spec; could also CONSUME them
- **OCI Registry endpoint** (ADR-0009) — content-addressed artifact store on
  the same router
- **BlobStore + ley-line content-addressing** — per-byte integrity, hash-keyed
- **Interlace signed receipts** (ADR-0007) — actor-keyed signatures over manifests
- **Bidi TOML ↔ capnp pipeline** (ADR-0025) — declarative operator surface

The model the ecosystem has settled on is `server.json` (MCP Registry spec,
schema `2025-12-11`). It's the standardized way for an MCP server to
declare its own **install + transport** contract: `name`, `description`,
`version` (required) plus `packages` (registry type, identifier,
transport, runtime/package arguments, environment variables), `remotes`,
`repository`, `icons`, `title`, `websiteUrl`, and a reverse-DNS `_meta`
extension point for consumer-specific hints.

**Note (2026-05-19 audit):** `server.json` does NOT carry the server's
tool catalog. The schema's `ServerDetail` has no `tools` field —
tools (and prompts, resources) are discovered at runtime over MCP via
`tools/list` (resp. `prompts/list`, `resources/list`) once the server
is running. `server.json` answers "how do I install / launch / reach
this server?"; the running server answers "what tools do you have?".
The `_meta.art.cloister/v1` extension (see ADR-0026 §"Where the `_meta`
extension lives" and `cloister-spec/mcp-tool/v1`) is how server authors
attach *cloister-side routing hints* over that runtime catalog —
specifically, how to partition the upstream `tools/list` into named
backend groups at build time.

## Decision

**Cloister adopts MCP `server.json` as the canonical repo-side tool contract.
`cluster.toml` references tools by namespaced name + version range. Cloister
resolves at build time against its registry, fetches the signed `server.json`
artifact, verifies integrity + signature, composes the wiring into
`cluster.capnp` → `cloister.capnp`.**

Operator-facing surface:

```toml
# cluster.toml

[inputs]
# Each input is a tool that ships server.json at its source.
rosary = { ref = "io.github.jamestexas/rosary",       version = "^0.1" }
mache  = { ref = "io.github.jamestexas/mache",        version = "^0.3" }
llo    = { ref = "io.github.jamestexas/ley-line-open", version = "^0.2" }

[[mcp_servers]]
input = "rosary"
# optional override of any _meta.art.cloister/v1 field

[[mcp_servers]]
input = "mache"

[[mcp_servers]]
# Escape hatch: tool with no server.json published — inline manual wiring
name = "zen"
command = "uvx zen-mcp-server"
transport = "stdio"
```

```toml
# cluster.lock.toml — generated, committed
[inputs.rosary]
resolved   = "0.1.3"
sha256     = "abc123..."
signer     = "sha256:rosary-actor-fingerprint"
fetched_from = "https://registry.example.com/io.github.jamestexas/rosary/0.1.3"

[inputs.mache]
resolved   = "0.3.7"
sha256     = "def456..."
# ...
```

Cloister's `task cluster:expand` step:

1. **Resolve** — for each `[inputs.*]` entry, hit the configured registry
   (cloister-as-registry per ADR-0016 OR the official
   `registry.modelcontextprotocol.io`) and pick the highest version
   matching the range
2. **Fetch** — pull the `server.json` + manifest from the OCI artifact
   store (cloister-as-OCI per ADR-0009) keyed by the resolved version's digest
3. **Verify** — signature against the input's declared signer pubkey;
   integrity against the artifact digest
4. **Compose** — for each `[[mcp_servers]] input = ...` entry, render the
   appropriate `Backend` kind in `cloister.capnp` (mcpProxy / udsForward /
   serviceBinding) based on the `server.json` transports + the optional
   `_meta.art.cloister/v1` hints
5. **Lock** — write `cluster.lock.toml` with pinned versions, fetched-from
   URLs, content digests, signer fingerprints

`cluster.lock.toml` is committed. `task cluster:up` requires the lock to
match the current `cluster.toml` (or `cluster:expand` re-renders).

### Where the `_meta` extension lives

Each tool's `server.json` declares its standard MCP surface (top-level
fields) AND can include cloister-specific hints under reverse-DNS
namespacing:

```json
{
  "$schema": "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
  "name": "io.github.jamestexas/rosary",
  "version": "0.1.3",
  "packages": [{ "registry_type": "npm", "identifier": "@jamestexas/rosary-mcp", ... }],
  "_meta": {
    "art.cloister/v1": {
      "tier": "cluster",
      "bundle_kind": "external",
      "preferred_transport": "uds",
      "uds_socket": "/run/rosary/rosary.sock",
      "service_binding_hint": "ROSARY_MCP"
    }
  }
}
```

Other consumers (Claude Desktop, Cursor, smithery, etc.) see the standard
fields + ignore the `_meta.art.cloister/v1` block. Per the MCP spec, `_meta`
is the official extension surface using reverse-DNS namespacing.

## Rationale

### Why MCP `server.json` (not a cloister-specific format)

The ecosystem has settled on `server.json` (current schema `2025-12-11`).
Inventing `cloister.fragment.toml` or similar:

- Forces tool authors to maintain two parallel descriptors (one for
  cloister, one for Claude Desktop / Cursor / etc.)
- Doesn't fit smithery / `registry.modelcontextprotocol.io` discovery
- Asks the user to learn two formats

The `_meta` extension point is the principled answer: keep the portable
contract portable, push cloister-specific hints into a namespaced
sub-object. **One canonical descriptor per tool, multiple consumers.**

Cloister already speaks `server.json` server-side per ADR-0016. This ADR
extends to the consumer side — same format, opposite direction.

### Why Nix-flakes-shaped inputs (not Terraform modules)

The user-facing pattern of Terraform / Nix flakes / Cargo / npm is
identical in shape: **named modules + version ranges + lockfile with
hash pinning**. All four solve the same composition problem. Cloister
needs that shape — but Terraform is wrong scale (cloud-resource-oriented,
HCL, state-managed), Cargo/npm are language-specific package managers
(not deploy composition), Nix flakes is the closest fit but its full
machinery (derivations, garbage collection, evaluator) is more than
cloister needs.

What cloister adopts from Nix flakes:
- `[inputs]` block naming + version range
- `cluster.lock.toml` shape (parallel to `flake.lock`)
- Inputs can be registry refs, file paths (`path:../mache`), or git URLs
- Lockfile pins resolved + integrity hashes

What cloister doesn't adopt:
- Derivations / nix-store / GC roots — cloister's substrate is workerd
  bundles + OCI images, addressed via cloister-as-OCI-registry
- Nix evaluator — cluster.toml is the declarative surface, not Nix

### Why content-addressing + signatures (defense in depth)

Each layer of the resolution stack catches a different attacker:

| Layer | Catches |
|---|---|
| Name (`io.github.agentic-research/mache`) | Wrong tool entirely |
| Version range (`^0.1`) | Incompatible API version |
| Resolved version (`0.1.3`) | Drift between runs |
| Content digest (`sha256:...`) | Modified-in-transit artifact |
| Signature (`sha256:actor-fp`) | Compromised registry |

The signing layer reuses cloister's Interlace receipts (ADR-0007 / RECEIPTS.md
§2.1) — same Ed25519 actor identity that signs MCP responses today.
Tools publish `server.json` signed by their actor; cloister verifies on
fetch. ley-line is the content-addressing primitive that pins the digest.

### Why filesystem `from = "../rosary"` is the dev-loop escape only

Operator's prod `cluster.toml` MUST reference named inputs (portable,
reproducible). Local dev iteration needs the filesystem escape (operator
is editing rosary + cloister simultaneously); supported via
`task cluster:expand --override io.github.jamestexas/rosary=../rosary`.

The override is CLI-only — never committed to `cluster.toml` itself, never
ends up in `cluster.lock.toml`. CI rejects manifests with filesystem
inputs (defense against accidentally shipping a path-coupled cluster).

## Bootstrap & migration

**Phase 1 — Shape (this ADR + the implementation arc):**
- Cloister `cluster.toml` accepts `[inputs.*]` blocks with `ref = "..."` + `version = "..."`
- Resolver fetches by URL (https or file) only; no registry hit yet
- Lockfile generated + committed
- Signature verification deferred (Phase 3)

**Phase 2 — Registry resolution:**
- Resolver hits the configured registry (default
  `registry.modelcontextprotocol.io`; operators can point at their
  own cloister-as-registry)
- Lockfile records `fetched_from` URL

**Phase 3 — Signature verification:**
- Each tool's actor publishes its signing pubkey at
  `<actor-base>/.well-known/interlace/index.json` (already cloister's
  endpoint shape — ADR-0007)
- Resolver verifies `server.json` signature against the resolved actor's
  current epoch pubkey
- Refuses to load on signature failure

**Migration for jamestexas's own tools:**
1. Drop `server.json` at root of rosary, mache, ley-line-open, notme
2. Convert existing recipe `cluster.toml`s to use `[inputs.*]` blocks
   (done 2026-12-27, `cloister-ca2582`: each recipe that runs one of them
   declares it as this repository's own cluster does, and ships its lock)
3. Generate initial `cluster.lock.toml`
4. Existing inline `[[mcp_servers]]` entries continue to work as the
   escape hatch (no forced migration)

## Alternatives considered

- **Inline-only `cluster.toml`** (status quo). Rejected: drift surface
  every time a tool changes; no reproducibility.
- **`cloister.fragment.toml` per tool repo** (initial proposal in design
  conversation). Rejected after MCP-spec research: `server.json` already
  solves this with broader ecosystem fit.
- **Terraform / Pulumi / Bazel**. Rejected: wrong scale for the
  problem; HCL/TS/Starlark are additional substrates to learn; cloud-
  resource bias.
- **npm packages per tool fragment** (`@rosary/cloister`). Rejected:
  ties cloister composition to the JS package ecosystem; non-TS tools
  (mache=Go, rosary=Rust) would need to publish JS shims.

## Consequences

**Positive:**
- Operators declare cluster topology by name, not by filesystem path
- Tools own their own contract (`server.json` in tool's repo)
- Reproducible — lockfile pins everything
- Defense-in-depth via signatures + content-addressing
- Fits MCP ecosystem (Claude Desktop, Cursor, smithery can all read the
  same `server.json`)
- Cloister-as-registry (ADR-0016) becomes load-bearing for operator
  workflows (positive: validates the existing architecture)

**Negative:**
- New surface area: resolver, lockfile, signature verification
- Bootstrap problem: registry needs to be running somewhere to resolve
  refs (mitigated: filesystem + https fallbacks in Phase 1)
- Tool authors must publish `server.json` to benefit from this — manual
  config inline still works (escape hatch)

## Coordinated with

- `cloister-1b59a2` — substrate-as-kernel framing; this is the first
  composition mechanism under that framing
- `cloister-8f57f0` — credential-isolation/v1; vault-proxy services
  could eventually be declared via `server.json` `_meta.art.cloister/v1`
  too (separate bead — out of scope for this ADR)
- `cloister-339a22` — agent-process/v1 design proposal; analogous
  composition shape for agent processes (out of scope here)

## Status

Accepted. Phase 1 is built: an input is resolved from its ref and pinned in the
lock. Phases 2 and 3 are not: no registry is asked for a name, and no signature
is checked. Implementation tracked by the new bead filed alongside this
ADR. Phases land as separate PRs; Phase 1 (input resolution, no
registry, no signatures) is the smallest fire-shaped first step.

## Amendment 2026-12-23 — an input's ref names its server.json

An input is a tool, and the resolver reads the bytes its ref names as the
tool's `server.json` (`resolveInput`, `cli/lib/cluster/resolve-inputs.mjs`).
Two readings of a ref did not hold to that.

- **`github://<owner>/<repo>@<ref>` names the repository's root
  `server.json`.** A ref that names no file in the repository fetched the
  repository's tarball from codeload.github.com, which is no server.json, so
  no input written that way resolved to the tool it names. The authoring
  guide's first example (`docs/integration/authoring-server-json.md` §5),
  ADR-0038's and the `rosary-dev` recipe's `io.github.org/<owner>/<repo>@<ref>`,
  which is sugar for it, each meant the root `server.json`, where this ADR's
  migration puts one. The form now names that file, the one
  `github://<owner>/<repo>/server.json@<ref>` names.
- **Bytes that are no server.json are refused.** A server.json is a JSON
  object, written as UTF-8 (RFC 8259 §8.1). Bytes that are not UTF-8, text
  that is not JSON, and a JSON value that is not an object are refused, naming
  the input, the file its ref names and which of the three they are. They
  were read as a server.json with no `_meta.art.cloister/v1` block: one
  backend claiming every tool, with no transport read and so read as
  sessionless, and a warning. mcp-tool/v1 gives that reading to a server.json
  whose block is absent (`leyline-schema-spec/mcp-tool/v1/wire/meta-groups.md`,
  "Heuristic fallback"), and to bytes that are no server.json it gives none.
  The refusal does not repeat the parser's message, which quotes the text: a
  `file://` ref may name a file that holds anything.

The resolver reads the bytes once (`readServerJson`), and each reading of the
tool's declaration reads the object it returns (`parseServerJsonMeta`,
`parsePackagesOci`, `deriveGeneratedBackends`). ADR-0059's whole-repository
pin of a source is not an input; its amendment of this date says what that
leaves it.

`cli/test/cluster/resolve-inputs.test.mjs` holds both: a whole-repository ref
fetches the root `server.json` and records that URL, and each kind of bytes
that is no server.json is refused with its message.

## Amendment 2026-12-23 — a ref is read by its grammar, and the `io.github.org/` form is retired

The resolver read a ref by its scheme's prefix and then by hand: a `file://`
ref by cutting the prefix off, a `github://` ref by splitting it at its last
`@` and at its slashes. `fetch` reads the URL it is given by the WHATWG URL
parser, which resolves a `.` or `..` segment and reads a `?` or `#` as the
start of a query or fragment, so the file fetched could be another than the
one the hand reading named. `file://host/x` was read as the relative path
`host/x`.

Every reader of a ref now reads it in one function (`readRef`,
`cli/lib/cluster/resolve-inputs.mjs`): the resolver, a `from` included, and
the lockfile-drift rail (`lint/lockfile-drift.mjs`), which had a reader of its
own. A ref is a URL, read by that parser, and before anything is fetched it
is refused:

- when it is not written as the parser writes it, naming the form to write,
  as an upstream base is (ADR-0082's `upstreamBaseRefusal`);
- when it names a username or password, without repeating it: cluster.toml
  would hold one in the clear, and `fetch` refuses such a URL;
- when a `file://` ref names a host or an escaped `/`, which Node's reader of
  a file URL (`fileURLToPath`) refuses, or has a query or fragment, which the
  path leaves out; when an `https://` ref has a fragment, which `fetch` does
  not send; and when a `github://` ref is read one way by its grammar and
  another by the parser (an `@` in the owner, which the parser reads as a
  username, or a port), or names a raw.githubusercontent.com URL the parser
  reads as another file.

**The `io.github.org/` form is retired.**
`io.github.org/<owner>/<repo>[/<path>]@<ref>` was another spelling of
`github://<owner>/<repo>[/<path>]@<ref>` (`cloister-771364`), said to match
the MCP registry's naming. It does not: a registry names a server
`<namespace>/<name>`, as a server.json's `name` writes it
(`io.github.agentic-research/mache`), and resolving one is asking a registry,
this ADR's Phase 2 (ADR-0016), which the resolver does not do. A ref in the
form is refused, naming the `github://` ref it stood for, so that a registry
name, once one resolves, is not read as a spelling of a GitHub path. The
examples that wrote the form (this ADR's table, ADR-0038, the guides and the
`rosary-dev` recipe) write the `github://` form, and the table's name is a
registry name.

`cli/test/cluster/resolve-inputs.test.mjs` holds each reading and each
refusal, with its message, and that a ref it refuses fetches nothing;
`lint/test/lockfile-drift.test.mjs` holds the rail to the resolver's reading.

## Amendment 2026-12-27 — a lock is its cluster.toml's

This ADR commits `cluster.lock.toml` and requires it "to match the current
`cluster.toml`". Nothing held it to that.

### What was there

The lock restates a part of each input's declaration: its ref, its version,
the URL its `server.json` was read from, and how its backends are reached. A
render reads the two files together, and none compared them. With an input
edited and the lock left as it was, `cloister cluster generate` exited 0 and
said nothing:

- An input that was no longer declared kept its backends in the gateway's
  declaration, and the gateway's config had lost the binding that reaches them.
- An input declared at another ref and version had the image and the tools of
  the one before.
- An input declared under another `serviceBinding` had backends that named the
  old one, and a config that bound the new one alone.

An input with no row in the lock was rendered as one that brings nothing. The
`rosary-dev` recipe shipped such an input: its `[inputs.llo]` followed
ley-line-open's `main`, no lock stood beside it, and the two backends its
gateway declared for ley-line-open were written by hand. By this date it
resolved to nothing at all, since the `server.json` on `main` named an image
its registry did not have.

`lint:lockfile-drift` compared one thing, the digest of an input read from a
file (`from = "file://…"`). `lint:dev-escape` refuses a `from` in any
`cluster.toml` git tracks, so it compared nothing.

### Decision

1. **A command that acts on a `cluster.toml` and its lock takes the lock that
   is that `cluster.toml`'s, and refuses any other** (`clusterLock`,
   `cli/lib/cluster/cluster-lock.mjs`). A `cluster.toml`'s lock is what
   `cloister cluster resolve` writes for it, as far as that can be told without
   asking a network. The refusal names each difference, and the command that
   writes the lock. A `cluster.toml` that declares an input and has no lock is
   refused the same way.
2. **What is compared is what the resolver writes of the declaration, by the
   functions it writes it with**, so the two cannot come apart:
   - The inputs that have a row, or a `[[generatedBackends]]` row, are the
     declared ones.
   - An input's row holds its ref, its version, and the URL its `server.json`
     is read from, which is its `from`'s when it has one (`declaredRow`).
   - A digest the declaration writes is the row's (`declaredDigest`).
   - Each image the row pins has a digest, or the declaration says why it has
     none (`mutableTagReason`, ADR-0041).
   - Its backends are of the kind, and name the bindings or the socket, that
     the declaration gives (`declaredTransport`). *Amended 2026-12-31:* or the
     vault service ([ADR-0092](0092-a-backends-credential-is-the-vaults.md) §6).

   What the resolver writes of the `server.json` itself (its groups, its image,
   whether it keeps a session) is known by that document's digest. A
   `server.json` that is a file on this machine is read again and compared by
   its digest. One that is not there is not, since a `from` may name another
   machine's file.
3. **What is not compared.** The lock's `cluster` and `version` name the
   cluster it was written for, and nothing is resolved from them. An operator
   image the lock has no row for is no difference: a render runs it by its tag
   and names it in its header, and a `--locked` run refuses it (ADR-0083 §3,
   §5).
4. **`cloister cluster resolve` writes the lock of a `cluster.toml` that no
   longer declares anything to resolve**, when a lock is there. It had left the
   old one as it was.
5. **A recipe whose `cluster.toml` declares an input ships its lock**, and
   `cloister init` copies it, so a scaffold runs what the recipe was resolved
   to. `--force` lets `init` write into a directory that holds files. Where the
   recipe ships no lock and one of another `cluster.toml`'s is there, `init`
   writes nothing and says so: that lock may hold what no resolve writes again,
   a local build's digest or an imported root filesystem. `rosary-dev` reads the
   `server.json` of the ley-line-open release this repository pins, and its
   gateway's backends for it are the ones that document declares.
   `lint:upstream-pins` and `task llo:bump` read and move that input in every
   `cluster.toml` git tracks.
6. **`lint:lockfile-drift` is gone.** What it compared is a part of 2, and the
   checks that render each cluster directory (`cluster:emit:check-drift`,
   `recipes:check`) hold every committed lock to its `cluster.toml`.

### Alternatives considered

- **Resolve when the two differ.** A render would then ask a network, and a
  ref that names a branch would move a pin nobody asked to move. Moving a pin
  is the operator's act.
- **Restate nothing.** A lock could keep only what it learns from each
  `server.json`, and a render take the rest from `cluster.toml`. The ref would
  still have to be compared, since the digest is that ref's document's, so the
  comparison stays, and every reader of a `[[generatedBackends]]` row changes.

Refusing is what a package manager does with a lock that lags its manifest.
`npm ci` lists each difference and names `npm install` (npm 10.9.9,
`lib/commands/ci.js`). `cargo --locked` answers "cannot update the lock file …
because --locked was passed to prevent this" (cargo 1.97.0). pnpm's lock
restates each dependency's `specifier`, as this one restates a ref, and
`pnpm install --frozen-lockfile` lists the ones that differ and names the
command that writes the lock (pnpm 12.26.0).

### What holds it

- `cli/test/cluster/cluster-lock.test.mjs` runs the resolver on a cluster of
  its own. The lock it writes has no difference, and each difference has its
  sentence. The test takes each key an input may have from the published schema,
  changes it, resolves again, and holds that the change is noticed exactly when
  the resolver writes another lock. It holds each lock git tracks to the
  `cluster.toml` beside it.
- `cli/test/cluster/lock-reading.test.mjs` runs every command that reads the
  two on a lock that is another `cluster.toml`'s, and holds that each names the
  difference before it writes or starts anything.
- `cli/test/cluster/cli-init.test.mjs` holds what `init` does with a lock.
- `cluster:emit:check-drift` and `recipes:check` render the root's cluster and
  each recipe's from its own lock.

## Amendment 2026-12-27 — a command acts on the cluster it is asked of

A `cluster.toml` and its lock are one cluster directory's, and an operator has
more than one: `cloister init` makes one for each cluster, beside this
repository's own.

### What was there

Each command found the directory for itself, and three of them did not ask:

- `cloister add` and `cloister artifacts pull` acted on the checkout the CLI
  runs from, and took no `--dir`. So a scaffold's `task pull`, run in the
  scaffold, listed the images of the checkout's lock, and an `add` run there
  added its input to the checkout's `cluster.toml`.
- `cloister runtime plan` took `--dir`, and read the checkout's cluster when it
  was not given.

Two environment variables that no document named, `CLOISTER_CLUSTER_TOML` and
`CLOISTER_LOCKFILE`, moved those three and `cluster resolve` to other files, and
won over a `--dir` that was given.

### Decision

1. **A command that acts on a cluster acts on the directory it is asked of**:
   the one `--dir` names, or else the one it is run in. Every command that takes
   one declares it, and the two variables are read no more. `cloister run` takes
   none: it starts the checkout's own gateway, so the checkout's cluster is the
   one it reads.
2. **One module finds the two files**
   (`cli/lib/cluster/cluster-directory.mjs`). Its functions take the directory,
   and have none of their own to fall back on, so code that gives them none
   fails instead of acting on another cluster.
3. **A directory that holds no `cluster.toml` was named wrongly**, so the
   command ends with 2 and names the directory. `cloister inspect` is the one
   command that goes on without a `cluster.toml`: it reports on a plan alone,
   when it is given no `--dir` and no flag that compares.
4. **A cluster with nothing to pin needs no lock.** `artifacts pull` in a
   cluster whose bundles all run local builds says that there is nothing to
   pull, where it had named a resolve that writes no lock.

### Alternatives considered

- **Look for a `cluster.toml` in the directories above**, as git and cargo find
  a repository and a package. An operator in the wrong directory would act on
  the cluster above it and not be told, which is the fault this ends. `--dir`
  says it in one word.

### What holds it

`cli/test/cluster/cluster-directory.test.mjs` runs every command that takes a
cluster directory as a process, once in the directory and once elsewhere with
`--dir`. Asked of a directory with nothing in it, and of one that is not there,
each refuses it by name. Asked of one whose `cluster.toml` the parser refuses,
each names that file. None writes. The test takes the commands from their
declaration, so a new one fails until it is asked too, and a command that says
it reads a cluster's files takes the directory. It reads the CLI's scripts with
TypeScript's parser: no other module joins either file's name to a directory.

## Amendment 2026-12-27 — a server.json that names no tools is served under its input's name

mcp-tool/v1 has a `server.json` with no `_meta.art.cloister/v1` block be one
backend, with a warning and no error, and leaves the shape of that backend to
the resolver (`leyline-schema-spec/mcp-tool/v1/README.md`, "Heuristic
fallback").

### What was there

The resolver wrote a row with no prefix and no claims, which said that every
call was the backend's. The gateway refuses a backend that does not say which
calls are its own ([ADR-0006](0006-derived-tool-schemas.md)), so the lock was
written and `cloister cluster generate` refused it. A server that publishes the
`server.json` the MCP registry asks for, and nothing of cloister's, could not be
an input.

### Decision

1. **The input's name is the backend's prefix.** The row gives `<input>_` as its
   `handlesPrefix` and its `stripPrefix`, and no claims. The gateway lists the
   server's `get` as `<input>_get`, and sends a call of that on as `get`. So a
   call is known to be the server's by its name, before the server has listed
   anything.
2. **The names are the operator's.** An operator writes the input's name, and it
   is unique in the cluster. A server that names no tools therefore takes no
   name the cluster has for something else. Two such inputs whose tools could
   share a name (`crumb` and `crumb_box`) are refused by the check that refuses
   any two backends that could.
3. **Every tool gets the prefix**, one that starts with it already too: `get`
   and `crumb_get` of one server are listed as `crumb_get` and
   `crumb_crumb_get`. Left as it is, the second would have the name of the
   first.
4. **The resolver still warns**, and says what the tools will be called. A server
   that wants them called something else declares the block.

A lock written before this holds the row the gateway refused. `cloister cluster
resolve` writes it anew.

### Alternatives considered

- **Ask the server for its tools when it is resolved, and claim them.** A lock
  is made from documents. It would need the server running, and would say what
  one run of it listed.
- **A key on the input for the prefix.** The input's own name says it: an
  operator who wants another prefix names the input so.

### What holds it

`cli/test/cluster/resolve-inputs.test.mjs` holds the row.
`gen/test/emit-workerd-code.test.mjs` resolves such an input, renders its
cluster and serves it with the built code: the server's tools are listed under
the input's name, and a call of each reaches the server by the server's own
name for it.

## Amendment 2026-12-27 — an input's version is the one its server.json states

An input names its `server.json` by `ref`, and may give a `version` beside it.
This ADR's examples wrote that as a range (`^0.1`), and the schema said that an
empty one "picks the latest".

### What was there

The ref alone picks the document, and nothing compared the version with it. The
resolver copied the declared text into the lock as `resolved`, so a ref moved to
another commit kept its old version in both files, and the lock said it had been
resolved.

### Decision

1. **A declared version is the one the `server.json` states, as it writes it.**
   The resolver refuses a document that states another, or none, and names both
   versions and the URL it read. `cloister add --version` is held to the same.
   There is no range: a ref names one document, so there is nothing to choose
   from.
2. **An input that declares none is not checked.** Its ref still pins it, and
   the lock the bytes.
3. **The lock's `resolved` is the version the document states**, whether the
   input declares one or not. A lock is its `cluster.toml`'s when a version the
   input declares is that one.

Cargo reads a git dependency so: it is refused when the `Cargo.toml` at its
`rev` states another version than its `version` admits. This repository's
ley-line-open crates are pinned by such a pair.

### Alternatives considered

- **Drop the field.** The ref is enough to resolve an input. The version is what
  a person reads, `lint:upstream-pins` holds each ley-line-open input to one, and
  the pair catches a ref that was moved to the wrong commit.
- **Read it as a range.** Choosing the newest version a range admits needs a
  registry to ask, which the resolver does not do yet (Phase 2).

### What holds it

`cli/test/cluster/resolve-inputs.test.mjs` holds the refusal and what the lock
records. `cli/test/cluster/cluster-lock.test.mjs` holds a changed version to be a
difference exactly when the resolver would not write the same lock.
