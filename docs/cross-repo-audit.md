# Cross-repo overlap audit: cloister, signet, notme, ley-line

**Filed:** 2026-05-18 · **Reviewed:** 2026-12-20 · **Bead:** `cloister-81eba4`

This page is a dated record, not a ledger. It holds two readings of the
surfaces cloister shares with its sibling repositories: what a walk of
them found on 2026-05-18, and what each tree showed when the findings
were read again on 2026-12-20. Nothing keeps it current after that date.
A finding's state today is in the bead or the ADR its row names, and in
the trees.

The review read each sibling's default branch, and cloister at the
commit that added the review:

| Repository | Commit read | Committed |
|---|---|---|
| ley-line-open | `484eff7` | 2026-12-03 |
| notme | `4d84b70` | 2026-08-07 |
| signet | `6442262` | 2026-11-04 |
| ley-line | not read | |

The audit ordered its five findings by coordination cost: the first
needed an architectural decision before any one repository could move,
and the last were cleanup nobody had scheduled. The sixth was found at
the review.

| # | Surface | Found 2026-05-18 | At the review, 2026-12-20 | Where its state is kept |
|---|---------|------------------|---------------------------|-------------------------|
| 1 | Capability identifier scheme | Three schemes, and no document saying which names what | **Open.** ADR-0028 says which names what and is still Proposed. Neither notme nor signet cites it | [ADR-0028](adr/0028-capability-scheme.md) |
| 2 | The `leyline-sign` crate | Four copies | **Closed.** One crate, ley-line-open's. cloister's and signet's forks are deleted | [ADR-0045](adr/0045-leyline-sign-lift-to-llo.md), `signet-d583bd` |
| 3 | `vault/` | Two copies | **Closed.** notme's is deleted | `notme-9af5dd` |
| 4 | `interlace-spec/` and its consumers | No pin, and no list of consumers | **Open**, as found | no bead |
| 5 | The schema-bridge tool | cloister's tool, and a copy lifted into notme | **Open in notme.** cloister's tool moved to ley-line-open. notme keeps its copy | `notme-ea5c65` |
| 6 | `manifest/identity.capnp` | Not looked at | **Open.** cloister's copy of notme's schema is kept equal to it by hand | [ADR-0036](adr/0036-schema-bridge-multi-output.md), amended 2026-12-28 |

Each section below gives the audit's text as it was filed, then what the
review read.

---

## 1. Capability identifier scheme

### Found on 2026-05-18

Three independent schemes for "name a capability" coexist today:

| Repo | Format | Example | Reference |
|------|--------|---------|-----------|
| **signet** | `urn:signet:cap:<action>:<resource>` (URN) | `urn:signet:cap:sign:artifact`, `urn:signet:cap:mcp:rosary.bot/<email>` | `pkg/attest/x509/bridge.go:107`, `pkg/oidc/cloudflare.go:43` |
| **notme** | `wimse://<authority>/<context>/<id>` (WIMSE identity URI) | `wimse://notme.bot/{context}/{id}` | `schema/identity.capnp:74,204,211`, `docs/design/008-bridge-cert-csr-wimse.md` |
| **cloister** | `cloister/<name>/v<n>` (reverse-DNS-ish path) | `cloister/credential-isolation/v1`, `cloister/interlace-discovery/v1` | ADR-0024, ADR-0027 |

These are not equivalent: signet's URNs encode an action+resource
binary (`sign:artifact`), notme's WIMSE URIs encode a workload
identity (`wimse://notme.bot/context/id`), and cloister's reverse-DNS
paths name a capability *interface* (provides/requires sides per
ADR-0027). All three have legitimate use cases, but no document says
*which scheme owns which concept*.

This breaks at the seams: when an Interlace cert from signet carries
`urn:signet:cap:sign:artifact` and arrives at a cloister bundle that
declares `provides = ["cloister/sign-helper/v1"]`, neither side has
a documented protocol for matching them up.

**Recommended action.** Draft **ADR-0028** in cloister that
reconciles the three. Three plausible outcomes:

- **(a)** **All three scopes are distinct types.** Signet URNs name
  *capability grants on certs*; notme WIMSE URIs name *workload
  identities*; cloister paths name *capability interface contracts*.
  The matchmaker (ADR-0027) operates on cloister paths; the cert
  carries the URN; the workload presents the WIMSE URI. Three
  schemes, three concerns, one mapping document.

- **(b)** **WIMSE wins.** Standardize on `wimse://` for everything;
  signet rewrites URN-emitting code; cloister adopts the WIMSE
  shape. Larger blast radius (cert payload change) but a single
  vocabulary.

- **(c)** **Reverse-DNS wins.** Standardize on `cloister/<name>/v<n>`
  shape; signet emits this in cert extensions; notme schemas adopt
  it. Aligns with the kernel-of-capabilities framing but means
  abandoning WIMSE (which has external consumers — Cloudflare Access
  integration).

Author's read: **(a) is the right answer.** Three concepts, three
names is honest. The ADR should publish the mapping table so any
future implementer can translate. Blocker for `cloister-2f021f`
(WIMSE vs SPIFFE) and `cloister-963a5c` (Sigstore workflow).

### At the review, 2026-12-20

ADR-0028 was drafted the day the audit was filed and takes outcome (a):
three lanes, one concern each. It is still Proposed
([`docs/adr/INDEX.md`](adr/INDEX.md)). Its implementation arc has five
steps, and the first was landing the ADR. Of the other four:

- **The mapping document exists** (step 2). It is ley-line-open's,
  `leyline-schema-spec/_capability-mapping.md`: the `cloister-spec/` tree
  the ADR places it in was deleted here when ley-line-open took the
  substrate specs. It is a draft dated 2026-05-18.
- **The lint exists** (step 4). `lint:capability-scheme`, in `task lint`,
  refuses a `provides` or `requires` value that is not
  `cloister/<name>/v<n>`. No input in this repository's `cluster.toml`
  or in a recipe's declares either yet.
- **No sibling points at the mapping** (step 3). Neither notme nor
  signet names ADR-0028 or the mapping document. Each still writes its
  own lane, as the ADR expects: signet `urn:signet:cap:`
  (`pkg/oidc/cloudflare.go`), notme `wimse://` (`schema/identity.capnp`).
- **It has not been promoted** (step 5). The ADR makes that wait on the
  lint and on one sibling adopting the mapping.

The ADR names `cloister-224917` as its tracking bead, and the audit
named `cloister-2f021f` and `cloister-963a5c`. None of the three is in
`.beads/beads.jsonl`.

## 2. The `leyline-sign` crate

### Found on 2026-05-18

The crate that does Ed25519 CMS/PKCS#7 signing + cert verification
exists in **four repositories**, with three different identities:

| Repo | Crate name | License | Files |
|------|------------|---------|-------|
| **cloister** | `leyline-sign` | AGPL-3.0-or-later | `lib.rs`, `cert.rs`, `cert_chain.rs`, `cms.rs`, `error.rs`, `ffi.rs`, `oid.rs`, **`bin/helper.rs`**, **`host/`** module |
| **signet** | `signet-sign` | Apache-2.0 OR MIT | `lib.rs`, `cert.rs`, `cms.rs`, `error.rs`, `ffi.rs`, `oid.rs` (no host, no helper) |
| **ley-line** | `leyline-sign` | AGPL-3.0-or-later | `lib.rs`, `cert.rs`, `cms.rs`, `error.rs`, `ffi.rs`, `oid.rs` (no host, no helper) |
| **ley-line-open** | (separate path: `rs/ll-open/sign/`) | — | parallel copy |

cloister's version is the most complete — it carries the
`leyline-sign-helper` binary + `host` feature gate per ADR-0019, in
addition to the wasm-buildable verifier core that all four share.

**Risk:** The cert/CMS/oid code drifts. A CVE in one repo's `cert.rs`
doesn't auto-propagate; a fix in `signet-sign` doesn't reach
`leyline-sign`. The repos differ in license posture too (AGPL vs
Apache+MIT), which complicates an obvious "just make signet depend on
leyline-sign" answer.

**Recommended action.** Three plausible outcomes:

- **(a)** **Promote `leyline-sign` to its own ART repo** (e.g.
  `~/remotes/art/leyline-sign/`); all four current sites depend on
  it. License has to be the more permissive choice (Apache-2.0 OR
  MIT) for signet to consume; that means relicensing cloister's host
  helper. **Highest one-time cost, lowest steady-state.**

- **(b)** **`leyline-sign` stays in cloister, signet vendors from it.**
  Signet drops `signet-sign` + git-subtree-pulls `cloister/rs/crates/sign/`.
  License has to reconcile (one side gives ground); cloister becomes
  the upstream of record. **Medium cost.**

- **(c)** **Accept the duplication.** Document the four copies in this
  table, set up a CI lint that fails if `cert.rs`/`cms.rs`/`oid.rs`
  byte-diverge across the repos, and treat them as "auto-pinned
  copies." **Lowest one-time cost, highest steady-state friction.**

Author's read: **(b) is the next concrete step** — cloister already
hosts the helper binary, which is the value-add. Tracked by
`cloister-12b062` (P1, OPEN). Decision needs license reconciliation
first.

### At the review, 2026-12-20

One crate is left, by none of the audit's three outcomes: the crate went
to ley-line-open, and cloister's and signet's forks were deleted.

- **ley-line-open** holds it at `rs/ll-open/sign/`: `leyline-sign`,
  AGPL-3.0-or-later, with the helper binary and the `host` module that
  only cloister's fork had.
- **cloister** deleted `rs/crates/sign/`
  ([ADR-0045](adr/0045-leyline-sign-lift-to-llo.md), its follow-up of
  2026-07-09). `rs/crates/` holds `cas` and `host-runtime`. cloister
  builds the helper from ley-line-open's crate at its pinned revision
  (`task rs:sign:helper`), and the Worker imports ley-line-open's
  published `leyline_sign.wasm` by digest.
- **signet** dropped its `rs/crates/sign/` fork under `signet-d583bd`
  and has no Rust source.
- **ley-line** was not read. `cloister-59c60e`, filed 2026-06-24, says it
  uses ley-line-open's crate through a symlink.

`cloister-12b062`, which the audit named, is not in `.beads/beads.jsonl`.
`cloister-59c60e` is, and is still open: it describes the fork ADR-0045
deleted.

## 3. `vault/`

### Found on 2026-05-18

Two `vault/` directories exist:

- `cloister/vault/` — the canonical implementation, ADR-0010 +
  ADR-0013 + ADR-0021 substrate slice, per-bundle DOs, KEK source
  per ADR-0014.

- `notme/vault/` — legacy. notme's vault is a smaller surface that
  predates the ADR-0021 per-bundle work; the README explicitly says
  this is removed when `notme-9af5dd` closes.

**Recommended action.** Close `notme-9af5dd`. No coordination needed
between sessions — it's a notme-side delete + reference rewrite. The
finding here is just "this is still on the books," not "this needs
new design."

### At the review, 2026-12-20

notme's default branch tracks no `vault/` directory, and `notme-9af5dd`
is done. cloister's `vault/` is the one implementation.

## 4. `interlace-spec/` and its consumers

### Found on 2026-05-18

`interlace-spec/` is canonical inside cloister at the repo root.
Cross-repo consumers include:

- `notme/schema/identity.capnp` (cross-references the spec for
  WIMSE binding semantics — file:line `74` and elsewhere)
- `signet/pkg/` (no direct grep hit today, but the bridge cert
  format alignment work in `signet-882eca` references the spec)
- `ley-line/` (sigstore integration depends on the receipt-chain
  shape from `interlace-spec/0.1.0/RECEIPTS.md`)

No version pin or `go.mod`/`Cargo.toml` dependency links these — the
consumers either re-implement the schema (notme) or eyeball the spec
markdown (signet, ley-line). Last week's well-known epoch-index work
(`cloister-c13fa5`) bumped the discovery doc to **0.2.0** while
RECEIPTS.md is still at 0.1.0; there's no mechanism preventing the
consumers from drifting.

**Recommended action.** Two-step:

1. **Declare a versioned ABI.** `interlace-spec/0.2.0/` (or
   `0.1.1/`) becomes a frozen tag. The README at
   `interlace-spec/README.md` should call out the versioning
   contract: minor versions are additive-only; major versions
   require consumer migration.

2. **Add a consumer registry.** A file like
   `interlace-spec/CONSUMERS.md` enumerating who consumes what
   version + where in their tree. Today the cross-repo grep is the
   only way to find this; that's load-bearing tribal knowledge.

No bead exists for either step yet. File when scheduling.

### At the review, 2026-12-20

Neither step has been taken, and no bead tracks either.

cloister holds two versions. `interlace-spec/0.1.0/` is frozen: its
README states what a 0.1.x change may add (§7), `VECTORS.sha256` pins its
test vectors, and the `interlace-spec-drift` workflow fails a vector
change that comes with no change to the README. `interlace-spec/0.2.0-draft/`
is a draft with no `VECTORS.sha256`, and no rail checks a citation into
either version (`cloister-9d0960`, open). There is no
`interlace-spec/README.md` and no `CONSUMERS.md`.

The consumers the review found, none of which pins a version:

- **notme** keeps a copy of
  `interlace-spec/0.2.0-draft/test-vectors/receipt-canonical-bytes.json`
  at `worker/src/__tests__/vectors/`. The two files were byte-identical
  at the review. Each repository's tests read its own copy, and nothing
  compares the two. notme's `schema/identity.capnp` does not name the
  spec.
- **signet** cites `cloister/interlace-spec/0.1.0/README.md` §1.1 in
  `docs/spiffe-vocabulary-map.md`.
- **ley-line-open** cites `interlace-spec/0.1.0/README.md` for its
  JSON-as-carrier convention (`docs/TABLE_CONTRACT.md`,
  `rs/ll-core/schema-spec/LAYOUT.md`).

## 5. The schema-bridge tool

### Found on 2026-05-18

`notme/packages/schema-bridge/NOTICE` line 3:

```
Lifted from cloister/tools/schema-bridge/ (AGPL-3.0) on 2026-05-18
```

That happened **today**. The pattern of "I need the schema-bridge
output in repo X, so I copy the source" is already going to bite
when the AGPL-3.0 source picks up a security fix or a Phase 2
feature (capability ref shape per ADR-0027).

**Recommended action.** Three plausible outcomes:

- **(a)** **Promote `tools/schema-bridge/` to its own ART repo**
  (e.g. `~/remotes/art/schema-bridge/`); cloister + notme + future
  consumers depend on it as a published artifact. Mirrors the
  recommendation for `leyline-sign` in finding #2.

- **(b)** **Use git subtree** so notme's `packages/schema-bridge/`
  is auto-syncable from cloister's `tools/schema-bridge/`. Lower
  ceremony than promoting; loses the "single upstream" benefit.

- **(c)** **Accept the lift.** Add a CI lint in notme that fails the
  build if the `NOTICE` SHA doesn't match a recent cloister commit;
  forces a re-lift on every cloister change. Lowest cost, highest
  friction.

Author's read: **(a) is consistent with #2.** If we promote
`leyline-sign` we should promote `schema-bridge` at the same time —
they're both "ART-shared infrastructure that several repos want."

No bead exists yet. File one alongside the `leyline-sign` decision
so the answer is consistent.

### At the review, 2026-12-20

cloister no longer holds the tool, so the overlap is between
ley-line-open's crate and notme's copy.

- **ley-line-open** holds it at `rs/ll-open/schema-bridge`:
  `leyline-schema-bridge`, lifted from cloister under
  [ADR-0036](adr/0036-schema-bridge-multi-output.md)'s second phase.
- **cloister** has no `tools/schema-bridge/`. It fetches ley-line-open's
  released plugins by digest (`schema-bridge.lock.json`,
  `gen/fetch-schema-bridge.mjs`), and `lint:upstream-pins` holds that
  version to the other ley-line-open pins.
- **notme** still tracks `packages/schema-bridge/`, the copy the audit
  found, relicensed Apache-2.0 by its author. Its own design note,
  `docs/design/018-goal-zero-promotion.md`, lists it among the surfaces
  with no consumer, and `notme-ea5c65` (open) is the decision on what
  becomes of them.

## 6. `manifest/identity.capnp`

### Found at the review, 2026-12-20

`manifest/identity.capnp` is cloister's copy of notme's
`schema/identity.capnp`. Its header says notme's stays authoritative and
that the copy is synced by hand. At the review the two were equal apart
from that header.

`identity:zod:check-drift` (in `task lint`) and `identity:go:check-drift`
(in the `generated-drift` workflow) hold the files generated from the
copy to the copy. Nothing holds the copy to notme's. A file vendored
from ley-line-open is compared with the pinned release in CI
(`gen/vendor-llo-spec.mjs --check`, the `llo-checked` job), and this one
has no such check. notme's design note 018 lists the same gap from its
side: "no drift today; sync gate is manual".

No bead tracked it. [ADR-0036](adr/0036-schema-bridge-multi-output.md),
amended 2026-12-28, says how it ended: the copy is gone.

---

## What this audit is NOT

- **Not** a migration plan. The "Recommended action" cells say
  "do this," but each one needs its own ADR + bead before
  implementation starts.
- **Not** a vote of confidence in any of the three capability
  schemes from #1. ADR-0028 picks; this audit just maps the surface.
- **Not** comprehensive. It covers the five overlaps surfaced by a
  half-hour `~/remotes/art/` walk + the cloister bead backlog. A
  second pass focused on (e.g.) the `Taskfile.yml`s, the
  `wrangler.toml`s, the cargo workspace shapes would surface more.

The review of 2026-12-20 was not a second walk either. It read the five
findings against the trees, and came across the sixth while doing so.

## How this page is kept

It is not updated as a finding moves. Close the finding's bead, or amend
its ADR, and the state is recorded where git dates it. If the overlaps
are walked again, add that reading to each section under its own date,
and leave the earlier readings as they are.
