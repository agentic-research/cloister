# ADR-0031 — cloister.capnp as build artifact

- **Status:** Accepted (Phase 2 shipped 2026-06-17 via `cloister-345ad1`;
  Phase 3 shipped 2026-06-17 via `cloister-6b572a`; Phase 4a shipped
  2026-06-17 via `cloister-c919d7`)
- **Tracking beads:** `cloister-345ad1` (Phase 2), `cloister-6b572a` (Phase 3),
  `cloister-c919d7` (Phase 4a)
- **Pairs with:** ADR-0004 (capnp manifest, append-only schema
  evolution), ADR-0025 (bidi TOML ↔ capnp pipeline for `cluster.toml`),
  ADR-0026 (tool composition model + `[[generated_backends]]` in
  `cluster.lock.toml`), ADR-0027 (substrate-as-kernel capability
  matchmaker — future consumer of the unified operator surface).
- **Framing:** Closes the "one operator surface" half of the
  substrate-as-kernel arc (`cloister-1b59a2`). ADR-0025 moved
  *bundles + wires + storage* to TOML; this ADR moves *routes +
  backends* to TOML; together they make `cluster.toml` the single
  hand-edited file at the repo root.

## Context

Pre-Phase-2 of the "cloister.capnp as build artifact" arc, the repo
root carried two manifest files an operator was expected to edit:

- **`cluster.toml`** — bundles, wires, storage, inputs. The ADR-0025
  bidi pipeline made this the canonical TOML operator surface;
  `src/generated/cluster.ts` is a derived artifact.
- **`cloister.capnp`** — routes, backends, actor, policy. Still
  hand-edited capnp text. The TS module
  `src/generated/manifest.ts` was the only derived artifact in this
  half of the stack.

Two manifests at the operator surface is one too many:

1. **Different authoring languages.** TOML for half the cluster
   shape, capnp for the other half. The split has no semantic
   justification — both are operator-authored, both express cluster
   structure.
2. **Capnp tooling stays a hard dep.** ADR-0025 §"Why TOML" laid
   out why capnp is a poor authoring language for the on-call SRE
   case; the same argument applies to routes + backends.
3. **The ADR-0026 lockfile already crosses the seam.** Phase 1 of
   the LLO arc (`cloister-05334b`) wired
   `cluster.lock.toml [[generated_backends]]` directly into
   `cloister.capnp`'s `/mcp.backends` list at build-manifest time.
   That overlay only makes sense if `cloister.capnp` is already
   tooling-mediated; pushing it the rest of the way to fully-generated
   removes a mixed-state hazard ("did I edit the right file? did the
   lockfile overlay land?").
4. **ADR-0027's matchmaker assumes a single operator surface.** The
   substrate-as-kernel framing makes `cluster.toml` the n-dimensional
   capability declaration the matchmaker walks; routes are the
   public-facing edge of those capabilities. Keeping routes outside
   `cluster.toml` keeps them outside the matchmaker's awareness.

## Decision

**`cloister.capnp` is a build artifact.** Operators author
`cluster.toml`; the emitter
(`scripts/emit-cloister-capnp.mjs`) projects routes into a canonical
`cloister.capnp` Gateway value. The downstream pipeline
(`scripts/build-manifest.mjs` → `src/generated/manifest.ts`) stays
unchanged in shape; it just reads a generated file instead of a
hand-edited one.

**Amended 2026-12-09 ([ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md)):** the
rendered form of the gateway's declaration is `gateway/gateway.json`, which
the gateway reads when it starts. `cloister.capnp` is a second rendering
that nothing runs, so it retires, with `build-manifest.mjs` and
`src/generated/manifest.ts`.

### Decade arc (Phase 2 = this ADR)

```
Phase 1 (cloister-05334b, shipped 2026-05-26)
  cluster.lock.toml [[generated_backends]]
  → build-manifest.mjs overlay
  → src/generated/manifest.ts (with lsp/lifecycle/sheaf backends)
  Hand-edited cloister.capnp at repo root still required.

Phase 2 (cloister-345ad1, this ADR — 2026-06-17)
  cluster.toml [[routes]] → emit-cloister-capnp.mjs
  → canonical cloister.capnp (auto-generated, drift-gated)
  → build-manifest.mjs (lockfile overlay still applies)
  → src/generated/manifest.ts
  Hand-edited cloister.capnp NO LONGER at the operator surface for
  this repo's root. Per-recipe cloister.capnp still hand-edited
  (Phase 3 scope).

Phase 3 (cloister-6b572a, this ADR — shipped 2026-06-17)
  Each per-recipe directory ships cluster.toml as the operator-readable
  surface. Hybrid Model A applied (see Phase 3 Consequences below):
  cluster.toml + cloister.capnp BOTH ship; cluster.toml is the
  source-of-truth declaration; cloister.capnp preserves per-recipe
  gateway metadata until Phase 4a lands [gateway] in TOML. lint:recipes
  gates the toml lane independently of the capnp lane. task init
  scaffolds cluster.toml alongside the existing files.

Phase 4a (cloister-c919d7, this ADR — shipped 2026-06-17)
  [gateway] table lands in cluster.toml schema; emitter consumes it
  + falls through to ART-default template when absent (back-compat
  warning to stderr); root + all 3 recipes migrated; Pure Model A
  invariant live at recipe level via lint:recipes drift gate. The
  recipes' cloister.capnp files are now byte-identical to
  emit(cluster.toml). Phase 4b (cloister-c9686f) handles the
  per-upstream backend retirement to lockfile pattern.

Phase 4b (deferred — `cloister-c9686f` per-upstream beads)
  Mache + rsry + BEAD_STORE + vault-proxy + lsp/lifecycle backends
  retire to the lockfile-driven backend pattern. Cluster.toml's
  [[routes.mcp.backends]] shrinks to just intra-cluster bead-store
  shells. Mcp upstream backends become lockfile-only (cluster.lock.toml
  [[generated_backends]] driving build-manifest's overlay).
```

### Phase 2 scope (what shipped)

`manifest/cluster.capnp` gains a `Route` field + per-kind specs
(append-only ordinals per ADR-0004; `Cluster.routes @5
:List(Route)`). The bidi pipeline (ADR-0025) round-trips
`[[routes]]` losslessly. A new emitter,
`scripts/emit-cloister-capnp.mjs`, reads `cluster.toml` →
`parseTomlToCluster` → renders canonical capnp text.

Output is byte-stable: two consecutive runs on the same input produce
identical bytes. The drift gate
(`task emit:cloister-capnp:drift`) is wired into `task verify`,
matching the shape of `task cluster:toml:roundtrip` and
`task cluster:zod:check-drift`.

### What's pinned in the emitter (Phase 2 only)

Three Gateway-level fields aren't in `cluster.toml` today; the
emitter carries them forward from a hardcoded ART-default template:

- **`gateway.metadata`** — `name = "cloister-art"`, `version = "0.1.0"`.
  Distinct from `cluster.metadata` ("art-default") per ADR-0009;
  changing the emitter default + committing the cloister.capnp delta
  is the override path today.
- **`actor`** — `fingerprint = "sha256:placeholder-pinned-at-deploy-time"`,
  algorithm = ed25519, etc. ART-default placeholder per ADR-0007.
- **`policy`** — `maxCertLifetimeSeconds = 300`, `requireInterlock =
  true`, `minAlgorithm = "ed25519"`. ART-default per ADR-0007.
  *(Amended 2026-12-23: the defaults are the schema's, `requireInterlock` is
  `false`, and the gateway refuses `true`; see the amendment below, and
  ADR-0007's "the lease check applies the declared policy".)*

Phase 3+ adds a `[gateway]` section to `cluster.toml` so operators
can override these via the TOML surface without editing the emitter.

### Layering: lockfile overlay stays in build-manifest

The emitter does NOT inject `cluster.lock.toml [[generated_backends]]`
rows into `cloister.capnp`. That overlay stays in
`scripts/build-manifest.mjs:overlayLockfileBackends` (Phase 1
location, unchanged).

Rationale: pre-revision, the emitter merged lockfile rows. The
downstream `build-manifest` overlay then saw them as hand-shell
collisions on every regen — same-name → "generated WINS" → noisy
warnings + redundant replacement. One source of truth per overlay:
`cloister.capnp` carries the cluster.toml routes; build-manifest
injects the lockfile rows.

The net effect on `src/generated/manifest.ts` is identical to Phase 1.

## Phase 3 closure notes (added 2026-06-17, `cloister-6b572a`)

Phase 3 migrated the three shipped recipes (`agent-cluster`,
`oss-launch-minimal`, `rosary-dev`) to the post-Phase-2 shape. The
implementation chose **Hybrid Model A** over pure Model A / Model B
after evaluating both:

- **Pure Model A (regenerate via emitter, drop hand-edited capnp):**
  the Phase 2 emitter pins `gateway.metadata`, `actor`, and `policy` to
  ART-default values (see "What's pinned in the emitter" above).
  Running the emitter on the recipe TOMLs would regress
  `cloister-agent-cluster` → `cloister-art` and turn
  `oss-launch-minimal`'s permissive policy into identity-required.
  Both are operator regressions — the recipes lose their distinctive
  gateway identity until Phase 4.

- **Model B (cluster.toml only, run emitter at scaffold time):** the
  scaffolded recipe doesn't carry the emitter source. Operators would
  need to either (a) install the cloister tooling separately to
  regenerate cloister.capnp from cluster.toml, or (b) accept a
  scaffold output that has no runtime manifest. Neither is acceptable
  for a "scaffold and go" UX.

- **Hybrid Model A (shipped):** both files ship per recipe. `cluster.toml`
  is the operator-readable source; `cloister.capnp` stays hand-edited
  to preserve per-recipe gateway metadata. `lint:recipes` Phase 3 gates
  cluster.toml through `parseTomlToCluster` so schema drift in the TOML
  lane is caught independently of the capnp lane. The full
  byte-identical drift gate (capnp = emitter(toml)) ships at Phase 4
  once the emitter consumes `[gateway]` from cluster.toml.

Documented deltas between each recipe's cluster.toml routes and the
hand-edited cloister.capnp at HEAD: **none on routes** — every route in
each recipe's TOML matches the route list in the recipe's cloister.capnp.
Phase 4's byte-identical regen needs the emitter to learn `[gateway]`
+ inline route comments; the route content itself is already aligned.

For `rosary-dev`, the `lsp` and `leyline-lifecycle` backends in
`cluster.toml [[routes.mcp.backends]]` are hand-declared (no lockfile
overlay in the recipe — recipes don't ship `cluster.lock.toml`). This
mirrors the existing hand-edited recipe cloister.capnp. Phase 4b retires
both representations once recipes participate in the lockfile pattern
(`cloister-c9686f`).

## Phase 4a closure notes (added 2026-06-17, `cloister-c919d7`)

Phase 4a closes the Hybrid Model A → **Pure Model A** transition:

- **Schema add:** `manifest/cluster.capnp` gains `Cluster.gateway @6 :Gateway`
  (append-only ordinal per ADR-0004) plus parallel `Gateway`, `Actor`,
  `InterlacePolicy`, and `GatewayMetadata` structs. Mirrors
  `Cloister.Gateway` from `manifest/cloister.capnp`; same self-contained
  rationale as the Phase 2 `Route` mirror. TS types regenerated in
  `src/manifest/cluster-types.ts` + `src/generated/cluster.zod.ts`
  (via schema-bridge) + `src/generated/cluster.ts` (via cluster:toml).
- **Bidi pipeline:** `parseTomlToCluster` defaults missing `[gateway]`
  to the canonical all-empty value (back-compat for pre-Phase-4a
  cluster.toml); `clusterToToml` emits `[gateway.metadata]`,
  `[gateway.actor]`, `[gateway.policy]` subtables, dropping
  empty-string + zero-value + (conditionally) false-boolean fields
  so the canonical form stays minimal. Empty Gateway value → no
  `[gateway]` section emitted (matches the `[inputs]` + `[[routes]]`
  empty-omit rules).
- **Emitter consumes `[gateway]`:** `scripts/emit-cloister-capnp.mjs`
  reads `cluster.gateway` from cluster.toml. Two-state semantics
  (no field-level merge): all-empty → ART-default template + stderr
  warning; any field populated → operator values land VERBATIM.
  Verbatim is critical for `oss-launch-minimal` which explicitly
  sets `actor.fingerprint = ""` + `actor.pubkeyBinding = ""` to
  disable Interlace discovery — a field-level merge would clobber
  those legitimate empty values with the placeholder template.
- **Pure Model A drift gate:** `scripts/lint-recipes.mjs` runs
  `emit(cluster.toml)` and asserts byte-identity against the
  committed `cloister.capnp`. For recipes shipping both files,
  this enforces the post-Phase-4a invariant: the only operator
  surface is `cluster.toml`; `cloister.capnp` is a derived
  artifact (same shape as the existing root-level
  `task emit:cloister-capnp:drift` gate in `task verify`).

### Documented per-recipe deltas after Pure Model A regen

Migrating the 3 recipes (`agent-cluster`, `oss-launch-minimal`,
`rosary-dev`) to the post-Phase-4a shape introduced two
documentation-grade deltas vs. the Phase 3 hand-edited
`cloister.capnp`:

1. **Capnp file IDs collapsed.** Phase 3 used per-recipe distinct
   IDs (`@0xa1c0157e1a1f00bb` for agent-cluster, `@...aa` for
   oss-launch-minimal, `@...0001` for rosary-dev). Post-Phase-4a,
   every recipe's regenerated `cloister.capnp` carries the single
   emitter constant `@0xa1c0157e1a1f0001`. Capnp identity at the
   schema level is preserved by file path + schema content; the
   per-recipe ID distinction was documentation-grade. If a future
   need surfaces (e.g. distinct workerd Worker IDs per recipe),
   `[gateway]` can extend with an `@id` field.

2. **Per-route inline comments dropped.** The Phase 3 recipes
   carried route-level `# ADR-0007: identity bridge` style
   comments above each `Route` entry. Canonical regeneration
   strips them. The intent moves to:
   (a) `cluster.toml` operator comments (when added — currently
       the canonicalizer also drops these, see existing
       Consequences note),
   (b) schema docstrings in `manifest/cluster.capnp` (per-variant),
   (c) ADRs + `docs/security/threat-model.md` for the why-layer.

### Back-compat fall-through

The emitter's all-empty → ART-default fall-through ensures
pre-Phase-4a cluster.toml files (which never declared `[gateway]`)
continue to produce byte-identical Phase 2 output. A stderr warning
documents the path so operators see when they're on it; the warning
disappears once they add `[gateway]` to their cluster.toml. The
`EMIT_CLOISTER_QUIET=1` env var silences the warning for drift
gates / tests / CI where stderr is asserted separately.

## Consequences

### Positive

- **One operator surface at the repo root.** `cluster.toml` is the
  single hand-edited cluster shape file. `cloister.capnp` joins
  `cluster.ts` + `manifest.ts` + `cluster.zod.ts` in the
  derived-artifact column.
- **Drift gate.** `task emit:cloister-capnp:drift` fails CI if the
  committed `cloister.capnp` diverges from what
  `emit-cloister-capnp.mjs` would generate. Operators can't accidentally
  hand-edit `cloister.capnp` without the gate catching it.
- **Schema additions go through ADR-0004.** Adding a new route kind
  means extending `Route.kind` union in `manifest/cluster.capnp` (one
  schema file, append-only). The TS mirror in
  `src/manifest/cluster-types.ts` + the schema-bridge zod regen +
  the bidi pipeline un-flattener all flow from there.
- **ADR-0027 matchmaker has a unified surface to walk.** When the
  matchmaker lands, routes are first-class capability declarations
  alongside bundles + wires + inputs.

### Negative / accepted trade-offs

- **Comments lost.** The hand-edited `cloister.capnp` had
  documentation-grade route-level comments (why this route exists,
  what it serves, which ADR it traces to). Canonical regeneration
  strips them. The intent moves to:
  (a) `cluster.toml` operator comments,
  (b) ADRs / `docs/security/threat-model.md` for the why-layer,
  (c) the schema (`manifest/cluster.capnp`) for the per-variant docstrings.
- **Per-recipe hand-edited cloister.capnp retired (post Phase 4a).**
  Phase 3 shipped Hybrid Model A (both files hand-editable). Phase 4a
  closes the loop: each recipe's committed `cloister.capnp` is now
  byte-identical to `emit(cluster.toml)`. `lint:recipes` drift gate
  enforces. `cloister.capnp` exists only as a build artifact at every
  level (root + recipes); operators author `cluster.toml`.
- **Gateway-level fields are operator-authored (post Phase 4a).**
  Operators set `gateway.metadata` / `actor` / `policy` via
  `cluster.toml [gateway.*]` subtables. The emitter's ART-default
  template now serves only as the back-compat fall-through for
  pre-Phase-4a TOML files that don't declare `[gateway]` — a stderr
  warning surfaces the path when it fires.
- **mache backend stays hand-declared in cluster.toml [[routes]].**
  Phase 4b (`cloister-c9686f`) retires it to the lockfile pattern;
  Phase 4a keeps it as the bridge case (lockfile-driven vs hand-shell
  coexistence is already a Phase 1 contract).

## Alternatives considered

### A. Keep cloister.capnp hand-edited; add `[[routes]]` to cluster.toml as an *additive* operator surface

Operators could write routes in either file; build-manifest would merge.

**Rejected:** mixed-state hazard is exactly what Phase 2 is trying to
remove. Two source-of-truth files for the same data is a recipe for
"did I edit the right one?" bugs.

### B. Move routes to `cluster.toml`, leave `cloister.capnp` deprecated-but-functional

Operators stop editing `cloister.capnp`; nothing regenerates it.

**Rejected:** drift would silently accumulate. The drift gate is a
load-bearing property of the design — without it, `cloister.capnp`'s
relationship to `cluster.toml` is undefined.

### C. Inline lockfile overlay into the emitter (Phase 2's initial design)

Emitter reads both cluster.toml + cluster.lock.toml; produces a
fully-materialized cloister.capnp.

**Rejected during Commit 4** after observing the double-overlay
collision in real `task manifest` runs. Build-manifest's pre-existing
overlay saw the emitter-injected rows as hand-shell collisions on
every regen. Layering preserves one source of truth per overlay.

### D. Skip the ADR; ship the emitter as an "internal tool" without naming the design

**Rejected:** this is a substrate decision an operator-six-months-from-
now needs to be able to reverse if a real signal emerges (e.g. operators
need per-route comments in the manifest, or Phase 3's [gateway] surface
turns out wrong). ADR-0004 made `cloister.capnp` a contract; ADR-0031
re-shapes that contract. Both halves deserve the same documentation
treatment.

## Rationale

The substrate-as-kernel framing (`cloister-1b59a2`) treats
`cluster.toml` as the n-dimensional capability declaration the
matchmaker (ADR-0027) walks. Routes are public-facing capabilities —
they're the edge of every `cloister/<name>/v<n>` interface a peer
sees. Keeping them outside `cluster.toml` keeps them outside the
matchmaker's reach, which would force a Phase 5+ "now move routes
into the matchmaker too" delta that's harder than just doing it now.

ADR-0025 set the bidi pipeline rail and made `cluster.toml` the
authoritative operator surface for half the manifest. Phase 1 of
the LLO arc (`cloister-05334b`) crossed the seam from `cluster.toml`
inputs into `cloister.capnp` backends via the lockfile. Phase 2
closes the loop: `cluster.toml` is fully authoritative;
`cloister.capnp` exists only as a build artifact for the workerd
runtime's consumption.

Per-recipe and per-upstream migrations (Phase 3 + Phase 4) are
separate beads. The decade thread `interlace-substrate/adrs`
tracks the unified arc.

## Amendment 2026-12-23 — the policy's defaults are the schema's (cloister-ca2582)

`InterlacePolicy`'s comments in both schemas said its lifetime "defaults to
300 (5 min) per the spec", and neither schema declared it, so each reader
filled the field a file leaves out with capnp's zero. A `[gateway]` that
wrote no `[gateway.policy]` gave the gateway a policy of
`maxCertLifetimeSeconds = 0` and `minAlgorithm = ""`. No Interlace spec
states a default for the policy's fields.

- **The schemas declare the defaults.** `manifest/cluster.capnp` and
  `manifest/cloister.capnp` write `maxCertLifetimeSeconds @0 :UInt32 = 300`
  and `minAlgorithm @2 :Text = "ed25519"`, so the generated schemas fill each
  in (`.default(300)`, and `"default": 300` in the published cluster.toml
  schema), and a default is declared once, as CLAUDE.md has it.
  `requireInterlock` keeps capnp's default, `false`. In a Cap'n Proto message
  a field is encoded against its default, so a message written under one
  default reads differently under another. No message of these structs is
  written: a declaration is TOML on the way in and JSON on the way out
  (`gateway/gateway.json`), and each reader fills a field the file leaves out
  from the generated schema. The Go types schema-bridge writes carry no
  defaults (`pkg/cluster/cluster.go`, as for `dynamicTools`).
- **The writer leaves out a default, and writes every other value.**
  `clusterToToml` writes each field of `[gateway.metadata]`,
  `[gateway.actor]` and `[gateway.policy]` whose value is not the one the
  parser gives a field the file leaves out (`writtenFields`), replacing the
  per-field rules Phase 4a describes (drop an empty string, a zero, and a
  `false` beside no other policy field). A declared
  `maxCertLifetimeSeconds = 0` is written, since leaving it out would read
  back as 300, and a value that is its default is not, so the shipped
  `cluster.toml` files no longer write `maxCertLifetimeSeconds = 300` or
  `minAlgorithm = "ed25519"`, and `gateway/gateway.json` leaves them out by
  the same rule (`minimalForm`).
- **A `[gateway]` that declares nothing is one whose every value is its
  default.** The fall-through Phase 4a describes takes the ART-default
  identity, `metadata` and `actor`, when `[gateway]` declares nothing, and its
  policy is now the schema's: `maxCertLifetimeSeconds = 300`,
  `minAlgorithm = "ed25519"`, and `requireInterlock = false` where the
  template wrote `true`. That template's identity publishes no Interlace
  document (its fingerprint is empty), and nothing else read the policy then, so
  the change was visible nowhere. Since the lease check reads it (ADR-0007,
  amended 2026-12-23), a `[gateway]` that declares nothing holds a
  certificate to 300 seconds, and the template's `true` would be refused. "Declares nothing" is compared with the
  parser's reading of a `[gateway]` the file leaves out, not with each type's
  zero, so a file that writes a default declares what one that leaves it out
  declares, as the writer, which leaves it out, needs. Any other value is the
  operator's, verbatim, with nothing merged.

## Amendment 2026-12-24 — the actor's algorithm is the schema's default (cloister-ca2582)

`manifest/cluster.capnp` and `manifest/cloister.capnp` write
`algorithm @1 :Text = "ed25519"` in `Actor`, as the amendment above has the
policy's `minAlgorithm`. Every shipped `cluster.toml` and the ART-default
identity wrote that value, and a `[gateway]` that declared something else and
no algorithm gave the gateway an empty one.

It is the one value the gateway takes: `checkGateway` refuses any other,
since each page that publishes the actor's key writes an Ed25519 key
(ADR-0007, amended 2026-12-24). So a cluster.toml that leaves it out declares
what one that writes it does. By the writer's rule above, the shipped
`cluster.toml` files and `gateway/gateway.json` no longer write it, and the
two recipes whose `[gateway.actor]` held nothing else no longer have the
table. The ART-default identity (`DEFAULT_IDENTITY`,
`cli/lib/cluster/emit-gateway.mjs`) states only what is not the schema's
default.

## Amendment 2026-12-30 — a gateway's declaration is made of its cluster's types (cloister-ca2582)

Phases 2 and 4a copied the gateway's structs into `manifest/cluster.capnp`: each
route and backend, the actor, the policy and the metadata, and the vault's
services after them. `cluster.capnp` gave three reasons. The operator's schema
stands alone, it does not depend on the schema of what is generated from it, and
each of the two extends its own ordinals. The copies were kept alike by hand. By
now they differed in two kinds a `cluster.toml` cannot write (a backend's
`httpForward`, retired by ADR-0015, and a vault service's `passthrough`), and
their comments differed in more: about ten statements were no longer what the
code does.

- **Each struct is defined once, in `cluster.capnp`.** `manifest/cloister.capnp`
  imports it and defines `Gateway` alone. The first two reasons hold as they
  did, since the import goes the other way: a gateway's declaration is rendered
  from its cluster's, so its schema depends on the cluster's. That is also the
  way the layers go (ADR-0081): the cluster's declaration is core, and the
  gateway's a feature.
- **One set of ordinals is enough.** An ordinal places a field in a Cap'n Proto
  message, and no message of these structs is written (the amendment of
  2026-12-23), so nothing read the copy's.
- **A gateway admits what a cluster can declare.** `httpForward` and
  `passthrough` went with the copy, and a declaration that holds one is refused
  as one that holds any other unknown kind is. An audit passthrough an operator
  declares is ADR-0040's follow-up, which adds its member to `cluster.capnp`,
  once.
- **What `[gateway]` gives the declaration is read from the two schemas**: each
  field both `Gateway`s have (`gatewayValue`, `cli/lib/cluster/emit-gateway.mjs`).
  A hand list of four said it before.
- **One field waits.** `supportedProtocolVersions` is the gateway's alone. No
  `cluster.toml` gives it, so every generated gateway serves MCP 2026-07-28 and
  no other revision (ADR-0015 Phase 2). It stays, and says so where it is
  declared, until it is decided whether an operator may add one.

`lint/test/gateway-schema.test.mjs` holds each type of the gateway's reader to
the cluster's, and each field of its `Gateway` to one a `cluster.toml` gives.

## Coordinated with

- **ADR-0004** — capnp schema-evolution rules apply to
  `manifest/cluster.capnp`'s `Route` field + per-kind specs.
  Append-only ordinals; never renumber.
- **ADR-0025** — bidi TOML ↔ capnp pipeline. Phase 2 extends the
  pipeline to `[[routes]]` rows via the same un-flatten /
  canonicalize pattern that handles `Bundle.kind` + `Wire.transport`.
- **ADR-0026** — `cluster.toml [inputs.*]` resolver outputs
  `cluster.lock.toml [[generated_backends]]`. Phase 2's emitter
  intentionally does NOT consume the lockfile; that overlay stays
  in `scripts/build-manifest.mjs` (Phase 1 location).
- **ADR-0027** — substrate-as-kernel matchmaker. Phase 2 prepares
  the unified operator surface the matchmaker will eventually walk.
  Routes become n-dimensional capability declarations alongside
  bundles + wires + inputs.

## Status table entry

| Capability | Reference | Bead | Notes |
|---|---|---|---|
| `cloister.capnp` as build artifact | ADR-0031 | `cloister-345ad1` (P2), `cloister-6b572a` (P3), `cloister-c919d7` (P4a) | Phases 2 + 3 + 4a shipped 2026-06-17. Phase 2: route surface in cluster.toml + emitter at repo root. Phase 3: per-recipe cluster.toml ships alongside per-recipe cloister.capnp (Hybrid Model A); lint:recipes gates the toml lane; task init scaffolds both files. Phase 4a (`cloister-c919d7`): `[gateway]` table in cluster.toml schema + emitter consumes it (fall-through to ART-default with stderr warning for back-compat) + root + all 3 recipes migrated + lint:recipes Pure Model A drift gate (committed cloister.capnp == emit(cluster.toml) byte-for-byte). Phase 4b (per-upstream backend retirement to lockfile pattern — mache + BEAD_STORE + vault-proxy + lsp/lifecycle) deferred to `cloister-c9686f`. |
