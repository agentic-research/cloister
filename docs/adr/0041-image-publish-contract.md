---
title: "ADR-0041: OCI image-publish contract: each backend repo publishes its own distroless image"
status: Accepted (2026-12-30)
date: 2026-07-06
---

# ADR-0041 — OCI image-publish contract: each backend repo publishes its own distroless image

- **Tracking bead:** `cloister-bd73a7` (this ADR + the rosary/mache/llo publish wiring it authorizes)
- **Pairs with:**
  - ADR-0038 (Derive bundle image from `packages[].oci` — this ADR **closes** its two deferred Opens: "publish pipeline" and "digest pinning")
  - ADR-0026 (Tool composition model — resolve→install→run; the `cluster.lock.toml` digest pin lives here)
  - ADR-0029 (Per-repo membership boundary for the OCI registry — the boundary that makes *each repo publishes its own* the natural shape)
  - ADR-0009 (Compute-substrate portability — the image is the bundle's deployment unit)
  - ADR-0030 (Multi-workerd substrate — the images a per-tenant process actually runs)

## Context

ADR-0038 taught cloister to *derive* a bundle's image from its input's
`server.json` `packages[].oci`, and explicitly deferred two things:

> **Open: publish pipeline.** … A tool that declares `ghcr.io/org/mache:0.13.0`
> but never pushes it produces a manifest that fails at `compose up`, not at
> resolve.
> **Open: digest pinning.** … which is *recommended* is a follow-up once a
> real publish pipeline exists.

Both Opens just bit real work. Auditing the three backend producers —
mache (Go), rosary (Rust), ley-line-open (Rust) — against the resolved
`cluster.lock.toml` shows the derivation is only as good as its premise,
and the premise is false today:

**Every producer already carries the image recipe, and none of them runs
it in CI.**

| Repo | Recipe present | What `release.yml` actually does |
|---|---|---|
| mache | `apko.yaml` + `melange.yaml` | builds binaries → `softprops/action-gh-release` (GitHub Release assets) |
| rosary | `apko.yaml` + `melange.yaml` + `image.Dockerfile` | builds `rsry` → `action-gh-release` + SLSA provenance |
| ley-line-open | `image.Dockerfile` | builds musl binaries → GitHub Release |

None has a `docker build-push` / `apko publish` step or `packages: write`.
rosary even declares `IMAGE_NAME: ghcr.io/${{ owner }}/rosary` as an env
var that is **never referenced again**. So each `packages[].oci` *names* a
ghcr image that CI never builds or pushes, and cloister's `inputs:pull`
(`pull_policy: never`) has nothing to pull. The recipe exists; the publish
step is missing.

Two secondary rot points surfaced in the same audit:

1. **The `packages[].oci` designation disagrees three ways.** In the
   resolved lockfile: llo bakes the tag into the identifier
   (`identifier = "ghcr.io/agentic-research/ley-line-open:0.5.6"`, no
   `version`); rosary splits (`identifier` + `version = "0.4.0"`); mache's
   *local* `server.json` carries no `packages[]` at all (the `github://…@v0.14.0`
   tag it resolves against does). Three shapes, one field.
2. **Recipe version drift.** rosary's `melange.yaml` pins `version: 0.1.0`
   while the release is `0.4.0`, and its `apko.yaml` builds `rosary:latest`.
   Even if wired today, it would publish the wrong version under a floating
   tag.

## Decision

Adopt a single **image-publish contract** across the backend producers.

### 1. Each backend repo publishes its own image

A backend tool's repository is the sole publisher of its container image.
CI, gated on a version tag, builds the image **from the recipe already in
the repo** and pushes it to ghcr under the repo's own namespace, with
`packages: write`. cloister does not build backend images — it *pulls*
them, consistent with ADR-0038's "cloister pulls an image, it does not
reproduce a build" and ADR-0029's per-repo OCI membership boundary.

This is **language-agnostic by construction.** apko assembles an image
from a *binary*, so mache (Go) and rosary/llo (Rust) use the identical
publish-job shape — the source language is invisible to the contract, the
same way `registryType: "oci"` makes the *builder* invisible to the
manifest (ADR-0038 §"Why `registryType`, not the build tool"). A repo that
prefers a Dockerfile (llo's `image.Dockerfile`) is equally conformant:
the contract fixes *what is published and how it is designated*, not *how
it is built*.

### 2. Canonical `packages[].oci` designation

One shape, for all producers:

```json
"packages": [
  {
    "registryType": "oci",
    "identifier": "ghcr.io/agentic-research/<name>",
    "version": "<x.y.z>"
  }
]
```

- **`identifier`** is the registry path **with no tag and no digest** — the
  address only.
- **`version`** is the human tag, and MUST equal **the tag the publish job
  actually pushes**. That is the whole rule: `<identifier>:<version>` has to
  resolve at the registry.

  **Corrected 2026-07-28.** This previously read "MUST match the git tag the
  publish job ran against *and* the `server.json` `version`". Those are two
  different strings whenever the git tag is `v`-prefixed, so the requirement
  was unsatisfiable, and the ecosystem split on which half to honour:

  | repo | publish job | image tag | `packages[].version` |
  |---|---|---|---|
  | rosary | `VERSION="${TAG#v}"` | `0.10.0` | `0.10.0` |
  | mache | `mache:${{ env.TAG }}` | `v0.19.0` | `v0.19.0` |
  | ley-line-open | (v-prefixed) | `v0.11.3` | `v0.11.3` |

  All three are **correct** — each matches its own pushed tag. The `v` prefix
  is a per-repo convention, not a mandate, and the ADR had no business
  requiring one.

  **Prerelease and platform strings are out of scope.** `1.0.0-beta.2`,
  `alpha`, `linux-amd64` and similar may or may not survive this path, and that
  is acceptable: `version` only has to work as a registry tag, never to parse
  as semver. A consumer deriving `<identifier>:<version>` neither sorts nor
  compares it. If a repo needs prerelease channels it declares whatever tag it
  pushes, and the rule still holds.

  This is checkable, unlike the old wording: a publish job can assert its
  pushed tag equals `packages[0].version` and fail if not. That assertion would
  have caught ley-line-open v0.11.2, which shipped an identifier with **no**
  version at all and therefore derived to nothing.
- The **digest** is not authored by hand; it is *resolved* — the publish
  job (or a resolve-time registry probe) records the pushed
  `sha256:…` into cloister's `cluster.lock.toml`.

This retires both deviant shapes: baking `:0.5.6` into `identifier` (llo)
conflates the mutable handle with the address and breaks ADR-0038's derive
rule 2 (`<identifier>:<version>`); an empty `packages[]` (mache local)
falls through to ADR-0038 rule 3 and yields no image.

**Amended 2026-12-09.** The tag inside `identifier` is the MCP server.json
format's own form for an oci package since schema 2025-10-11, and cloister
reads it as it reads this one. The lock keeps the address and the tag apart
whichever form a document writes. See the amendment below.

### 3. cloister consumes by digest

`resolve-inputs` already records `identifier` + `version` (+ optional
`digest`) into `cluster.lock.toml`; `emit-compose` already derives the
image. The delta this ADR ratifies:

- **Prefer `<identifier>@<digest>` when a digest is present** — a tag is
  the human handle, the digest is the pin. This makes `cluster.lock.toml`
  a true lock (a re-resolve that yields a different digest for the same
  version is a drift the `lint-lockfile-drift` gate already surfaces).
- **Publish-verification at resolve/pull time** — a registry manifest
  `HEAD` for the declared ref, so a never-pushed image fails at
  `task inputs:pull` (or a lint), not silently at `compose up`. Closes
  ADR-0038's "fails at compose up, not resolve" gap.

cloister-the-hypervisor (the `cloister:0.1.0` router image) is the
**consumer** in this contract, not a producer; it keeps its own build
path and is out of scope here.

## Rationale

### Why distributed publish (each repo), not centralized (cloister builds)

The tempting alternative — cloister wraps each repo's already-published
release binary into an image at `inputs:pull` time — was rejected:

- The recipes **already live in each repo** (apko + melange, mature,
  wolfi-based, distroless, SBOM-ready). Centralizing would strand that
  investment and duplicate it in cloister.
- It puts packaging ownership where the code lives. The repo that cuts a
  release knows its runtime deps; cloister does not.
- It preserves ADR-0038's consumer/producer split and ADR-0029's per-repo
  OCI boundary. cloister stays a puller.

### Why apko / distroless

The existing recipes already choose it: a distroless image with just the
binary — no shell, no package manager, minimal attack surface, SBOM on
`apko publish`. The contract standardizes on the posture the repos already
adopted rather than inventing one.

### Why digest over tag as the pin

A version tag is mutable (a re-push moves it); a digest is the content
address. Pinning `@sha256:…` in the lockfile is what makes a deploy
reproducible and makes `lint-lockfile-drift` meaningful. The tag stays as
the readable `version`; the digest is the enforcement.

## Producer contract (what each repo adds)

1. **A tag-gated publish job** in `release.yml`: `melange build` (APK from
   source) → `apko publish ghcr.io/<org>/<name>:<version>` (or
   `docker/build-push-action` for Dockerfile repos) → record the pushed
   digest. Needs `permissions: packages: write`.
2. **Recipe version tracks the git tag** — kill the `melange.yaml`
   `0.1.0` / `apko.yaml :latest` drift; the version is the tag.
3. **Normalized `server.json` `packages[].oci`** per §2 (identifier
   without tag, explicit `version`).

## Bootstrap & migration

1. **This ADR** — the contract, inside cloister, touching no external CI.
2. **rosary as the reference impl** (`cloister-bd73a7` follow-on) — fix the
   version drift, add the publish job, normalize its designation, prove one
   `inputs:pull` end-to-end.
3. **Replicate to mache + llo** once the pattern is proven.
4. **Flip cloister `[inputs.*]`** from `from = file://…` to digest-pinned
   `ref` for reproducibility.

## Alternatives considered

- **Cloister builds images from release binaries (centralized).** Rejected
  — see Rationale; strands per-repo recipes, wrong ownership, breaks the
  ADR-0038 pull-not-build and ADR-0029 boundary.
- **Tag-only, no digest pin.** Rejected — leaves ADR-0038's digest Open
  open; not reproducible.
- **Tag-in-identifier (llo's current shape).** Rejected — conflates the
  mutable handle with the address and breaks ADR-0038 derive rule 2.
  (Amended 2026-12-09: it is the standard's form since schema 2025-10-11.
  Cloister reads it, and the lock records the address and the tag apart.)
- **One shared reusable GH workflow across all three repos.** Deferred —
  DRY is attractive, but cross-repo workflow reuse is its own follow-up;
  get the contract and one reference impl right first.

## Consequences

- **Closes ADR-0038's two Opens** (publish pipeline; digest pinning).
- Each backend repo gains a publish job + `packages: write` — a
  supply-chain surface. rosary already emits SLSA provenance; extending
  provenance/signing (cosign, or an Interlace receipt over the image
  digest) to all three is the natural next seam.
- `cluster.lock.toml` becomes a genuine lock: digest-pinned, drift-checked.
- **Open: image signing.** A digest proves *what* you pulled, not *who*
  built it. Signing the digest (and eventually the ADR-0026 lockfile
  `signer` field carrying an Interlace receipt) is deferred to the
  receipt-signature phase already noted in the `cluster.lock.toml` header.

## Amendment 2026-12-09 — both forms of an oci entry, and every artifact the lock records

### What was there

§2 fixed one designation: `identifier` names the image with no tag and no
digest, and `version` is its tag. That was the MCP server.json format before
schema 2025-10-11. Since 2025-10-11 the format writes an oci package's
`identifier` as the full image reference with its tag
(`ghcr.io/owner/image:1.0.0`), and `version` is used only by npm, pypi and
nuget packages ([the registry's server.json changelog](https://github.com/modelcontextprotocol/registry/blob/main/docs/reference/server-json/CHANGELOG.md),
entry 2025-10-11). §2 called that shape deviant, but it is the standard's.

`cluster resolve` asked a registry for an entry's digest only when `version`
was set. An entry in the standard's form was neither pinned nor refused: the
lock recorded its tag inside `identifier`, the placements ran the tag, and
nothing said so. Two more gaps sat next to it:

- A producer's second image (notme publishes two) was probed, and when the
  probe failed its `[[inputs.<n>.ociBundles]]` row kept the tag with no
  `unresolved` to say why.
- The probe read an identifier's first path component as a registry host, so
  `acme/db` asked `https://acme/v2/db/…`. Docker reads that name as Docker
  Hub's, and cloister runs a bare name as a local build (ADR-0083 §2, §4).

### Decision

1. **Both forms are read into one lock row.** Docker's rules read the
   identifier (`parseImageRef`, ADR-0083 §2). Its tag is the one it writes,
   else `version` (the earlier form), else none, which Docker reads as
   `latest`. Its digest is the one it writes, else a `digest` field. The lock
   records `identifier` as the image's name, `version` as its tag and `digest`
   as its pin, whichever form the document writes, so every reader of the lock
   (ADR-0038's derivation, the placements, `runtime import`, Inv 10) reads one
   shape. An entry that states its tag or its digest two ways that disagree is
   refused, as is one whose tag or digest is empty: nothing says which it
   means.
2. **Every artifact the lock records is pinned, or refused.** The lock records
   the input's first artifact (`[inputs.<n>.oci]`) and each artifact a bundle
   in the producer's topology block runs (`[[inputs.<n>.ociBundles]]`). Each
   is held to §3 through one function, `pinArtifact`. A digest the document
   writes is used as written. Otherwise the registry is asked for the tag, and
   an image it does not resolve is refused, unless the input states a
   `mutableTagReason`; then the row records why it has no digest. An artifact
   no row records is never run, and no registry is asked for it.
3. **Only a registry the reference names is asked** (ADR-0083 §2). An artifact
   whose identifier names no registry and writes no digest is refused before
   anything is asked, and a `mutableTagReason` does not change that: it
   accepts a tag that moves, not a name no registry is asked for. One written
   by digest is recorded as written.
4. **The topology block names an artifact as the document writes it.** A
   bundle's `package` is matched to an artifact's `identifier` exactly as
   written, before any registry is asked. Naming it another way (without its
   tag, say) is a disagreement between the two lists, and is refused.

The producers this ADR coordinates write the earlier form, and their publish
jobs check the pushed tag against `version`. That still holds: the earlier
form validates against the current schema, and cloister reads it as before. A
producer that moves to the standard's form is read the same way; whether one
moves is its own decision.

### What holds it

`cli/test/cluster/resolve-inputs.test.mjs`:

- An entry in either form is read as the same name, tag and digest, and one
  that states its tag or digest two ways, or writes one empty, is refused.
- An entry in the standard's form is pinned by asking its registry for the tag
  inside its identifier, and refused when the registry does not resolve it.
  One with no tag asks for `latest`, and one written by digest asks nothing.
- An identifier that names no registry is refused before anything is asked,
  even under a `mutableTagReason`.
- A two-image producer's images are pinned each in its own row. A second image
  the registry does not resolve is refused, or recorded `unresolved` under a
  stated reason. An image no bundle runs is not asked for, and a topology
  block that names an image another way is refused before anything is asked.

### Still open

- The server.json schema defines no digest field on a package. Cloister reads
  a `digest` field, and a digest written inside the identifier; the documents
  read for this amendment do not say whether the registry accepts either.

## Amendment 2026-12-23 — the topology block, specified and read as written (cloister-ca2582)

### What was there

The 2026-12-09 amendment pins each image a producer's topology block names
(§2), and joins a bundle to its image by the identifier as the document
writes it (§4). The block is a `bundles` list in the server.json's
`_meta."art.cloister/v1"`. notme's names the bundle each of its two images
runs, and says what each bundle's tier, kind and port or socket are, which
the lock carries for Inv 14 to compare with what `cluster.toml` says
(`cloister-d8e8fb`).

No document specified the list. ley-line-open's mcp-tool/v1 specifies the
`art.cloister/v1` block and defines its `groups` and `tenancy` and no other
field
([`leyline-schema-spec/mcp-tool/v1/wire/meta-groups.md`](https://github.com/agentic-research/ley-line-open/blob/main/rs/ll-core/schema-spec/mcp-tool/v1/wire/meta-groups.md)):
a field it does not define is no error, and has no meaning in v1. The
resolver read the list as it found it. A row with no `name` or no `package`
was skipped, a fact of the wrong type was read as not stated, `package` was
trimmed before §4 matched it, a second row of one name replaced the first,
and a `bundles` that was not a list was read as none.

### Decision

1. **The list is specified here until mcp-tool/v1 defines it.** That spec is
   ley-line-open's, and it gained `tenancy` the same way, from ADR-0030 §A5.
   Each row is an object:

   | Field | Required | Value |
   |---|---|---|
   | `name` | yes | The bundle, as `cluster.toml` names it: a non-empty string, unique in the list |
   | `package` | yes | The image the bundle runs: an artifact's `identifier`, as the document writes it (§4) |
   | `tier` | no | A `Tier`: `hypervisor` or `cluster` ([ADR-0011](0011-hypervisor-bundle-boundary.md)) |
   | `kind` | no | The name of a member of `Bundle`'s `kind` union: `workerd` or `external` |
   | `httpPort` | no | A port's `port`, a UInt16: an integer from 0 to 65535, 0 for none |
   | `ipcSocket` | no | A port's `socket`: a string, `""` for none |
   | `rationale` | no | Prose for a reader, which cloister does not read |

   The resolver reads the values `tier` and `kind` may take from the capnp
   schema (`src/generated/cluster.schema.json`). A field the list does not
   define is not read, as mcp-tool/v1 has it for a group's: a later version
   may give it a meaning. An absent or `null` `bundles` is no list, as for
   `groups`. *(Until 2026-12-29 `httpPort` and `ipcSocket` were read as
   `ExternalBundle`'s fields of those names, which
   [ADR-0075](0075-one-graph.md) §22 retired: `cluster.toml` states a listener
   as a `[[bundles.ports]]` row. The list's own two are as they were.)*
2. **A row the resolver cannot read is refused**, naming the input, the row
   and the field, before any registry is asked: a `bundles` that is not a
   list, a row that is not an object, one with no `name` or no `package`, one
   whose `name` an earlier row names, and a fact that is no value of its
   field.
3. **A row is read as written.** `package` is matched as written, with
   nothing trimmed. A fact a row does not state is not stated.

### What holds it

`cli/test/cluster/resolve-inputs.test.mjs`:

- Each refusal, by its message, and rows read as written, a package with
  spaces around it among them.
- A row the resolver cannot read refuses the input before any registry is
  asked.
- What each row says of its bundle reaches the bundle's lock row, and a port
  of 0 reaches it as none.

### Still open

- mcp-tool/v1 does not define the list.
- The generated schemas bound a UInt16 below and not above, so the resolver
  writes `httpPort`'s upper bound itself.

## Coordinated with

- `cloister-bd73a7` (this ADR + the publish wiring).
- ADR-0038 (`cloister-3c4b0c`) — the derivation this completes.
- `cloister-31a988` (constellation umbrella — mache producer side).
