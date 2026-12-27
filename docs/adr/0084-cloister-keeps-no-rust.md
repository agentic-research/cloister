---
title: "ADR-0084: Cloister keeps no Rust; each crate it still has names its exit"
status: Accepted (2026-11-22)
date: 2026-11-22
tags: [rust, llo, boundary, migration, build]
tracking-bead: cloister-ca2582
# A coarse ceiling on cloister's Rust, in lines of tracked .rs files, read by
# lint/rust-exits.mjs. It only comes down: lower it when a crate leaves.
# Raising it is a change here that says why: 6000 → 6700 for the connections
# bridge (amendment of 2026-12-01).
rust-budget: 6700
relates_to:
  - 0035-cloister-llo-boundary.md
  - 0049-cloister-host-runtime.md
  - 0063-execution-v1-is-llo-owned-and-three-structs.md
  - 0079-microvm-runs-go-through-llo-execution-daemon.md
  - 0081-cloister-is-a-core-drivers-and-features.md
---

# ADR-0084: Cloister keeps no Rust; each crate it still has names its exit

## Status

Accepted (2026-11-22). The owner asked whether cloister has any reason to keep
Rust, and answered: "I don't think so." This ADR records that answer, says
where each remaining crate goes, and adds the rail that holds it.

## Context

ADR-0049's 2026-07-31 amendment moved the generic execution runtime to LLO.
Cloister keeps its own policy, authorization, audit, receipts linkage and CLI,
and none of that needs Rust. ADR-0035 (Proposed) had kept "bridge crates" in
cloister.

After #371 removed the mediator, cloister has four Rust trees, 5,943 lines in
all:

| Tree | Lines | What it is | Why it is Rust |
|---|---:|---|---|
| `rs/crates/cas` | 942 | LLO's `leyline-cas-ffi` (BLAKE3, partition fold), built for wasm32 for the gateway | So LLO's source enforces the substrate hash. Cloister replaced an npm BLAKE3 for that reason (`cloister-713b4e`). |
| `rs/crates/host-runtime` | 4,296 | Builds the spec, grant and evidence cloister hands LLO's execution daemon, and runs them through LLO's execution API | It uses LLO's generated execution/v1 builders and signing functions. ADR-0063 §1 forbids a hand-written copy of that wire format. |
| `tools/harness-sandbox` | 615 | Applies kernel confinement for a harness run, and checks the identity certificate's confinement digest before `Sandbox::apply` | It holds the only live kernel-level confinement assertions in either repository. |
| `tools/edge-probe` | 90 | The guest program that witnesses "no declared edge, no channel" inside a microVM | A static guest binary was the easiest thing to put in a minimal rootfs. |

Each one is a way to reach LLO's code, or LLO's kernel enforcement, from
cloister before LLO offers a way that is not Rust. None is cloister policy that
needs Rust for its own sake.

## Decision

### 1. Cloister's target is no Rust

Each Rust tree in cloister is migration state, and it names the work that ends
it. A new Rust tree is an amendment to this ADR, not a new crate. When cloister
needs LLO's Rust, it asks LLO for a surface that is not Rust.

### 2. Where each tree goes

- **`rs/crates/cas`**: LLO publishes `leyline-cas-ffi` built for wasm32 as a
  release artifact (ley-line-open#605), and cloister pins that artifact by
  digest, as it pins LLO's spec files. The reason for the bridge holds: LLO's source enforces the
  substrate hash, and a digest pin cannot drift the way a semver range can.
  The crate held ADR-0042's dev certificate minter too, which left it on its
  own (§7).
- **`rs/crates/host-runtime`** has two parts:
  - runs go through LLO's execution daemon (ADR-0079), which waits on
    ley-line-open#602 and ley-line-open#603;
  - LLO gives a caller that is not Rust a way to build a run's spec, grant
    and evidence from LLO's own definitions (ley-line-open#606). That could be generated
    TypeScript builders, a wasm32 build of the builders, or the daemon
    accepting the request and building it itself. Cloister then builds them
    without a copy of the wire format, as ADR-0063 §1 requires.
- **`tools/harness-sandbox`**: `cloister run` confines the harness through
  LLO's native backend, and checks the certificate against cloister's trust
  root before it issues the run (§6). LLO already holds the confinement
  assertions it took from this tree (`ley-line-open-704853`).
- **`tools/edge-probe`**: the witness becomes a script run in a pinned image,
  as compose-hold's workloads are. That waits for a microVM boot in CI, so the
  swap is proven rather than assumed.
- **`rs/`** (the workspace, its lock and its audit configuration) goes with
  the last crate in it.

### 3. A rail holds it

`lint/rust-exits.mjs` runs in `task lint`:

- every tracked Rust or Cargo file lies in a tree `RUST_EXITS` lists;
- every tracked `Cargo.toml` is a listed tree's own, so a new crate inside the
  workspace is refused too;
- each entry names its exit (a bead, an issue in a named repository, or an
  ADR), the rule Inv 13 applies to a process bundle;
- an entry whose tree is gone is refused, so the list only shrinks;
- cloister's Rust stays under `rust-budget`, in this ADR's frontmatter.

### 4. Amendment (2026-12-01): connections run through the host runtime until it leaves

ley-line-open 0.32.0 ships the connection broker (ADR-0046 Slice 1), so a
microVM can reach a declared target through it. Cloister has two ways to use
it:

- **Through LLO's execution daemon**, with a grant cloister builds without
  Rust. That is the host runtime's exit above, and it waits on
  ley-line-open#602, #603 and #606, which have not started.
- **Through the host runtime**, which already embeds LLO's backend and hands
  it the run. LLO serves an embedder the same broker
  (`leyline_runtime::Brokered`).

The second is taken, as a bridge with three limits:

- **The Rust holds no cloister policy.** What a run's connections are is
  decided in JavaScript: `runtime plan` lowers each microVM → kubernetes edge
  to a `cloister/connections/v1` entry and its confinement grant
  (`cli/lib/cluster/connections.mjs`). The host runtime only converts the
  plan's entries to LLO's own types, builds the document with LLO's
  canonical form (`leyline_schema_spec::connections`), and hands it to LLO's
  broker. That keeps ADR-0063 §1: no copy of a format LLO owns.
- **It leaves with the crate.** The bridge has the host runtime's exit,
  unchanged. When runs go through the daemon, the grant carries the same
  document, built by the same JavaScript lowering, and this Rust is deleted
  with the rest of the crate.
- **The budget rises once, by what the bridge needs.** From 6000 to 6700:
  the document builder and its vector tests (about 410 lines), and running a
  plan's connections through the broker (`cloister-f40a86`). It comes down
  when the crate leaves, as before.

The alternative was no connections until LLO's three issues land. A
connection that runs now proves the declared design end to end, and the
part that survives the bridge (the lowering, the document, the grants) is
the part the daemon path needs too.

### 5. Amendment (2026-12-05): a bundle's limits reach a microVM through the host runtime until it leaves

ADR-0088 has a bundle declare its CPU and memory once, and every placement
apply them. A microVM is started by the host runtime, which builds LLO's
`ResourceLimits` itself, so the declared numbers reach LLO through it, as a
bridge with §4's three limits:

- **The Rust holds no cloister policy.** `runtime plan` reads the
  declaration, refuses a value that is not exact (ADR-0088 §2) and writes
  the plan's `limits` in LLO's units: bytes, and a CFS quota and period in
  microseconds. The host runtime copies them into `ResourceLimits`. Where the
  plan declares none, it keeps the default it already had.
- **It leaves with the crate.** A grant built for LLO's daemon carries the
  same numbers from the same plan.
- **The budget does not rise.** The plan's field, the copy and their tests
  fit under 6700.

### 6. Amendment (2026-12-21): one canonicalizer per language, and each tree's exit as upstream stands

Two of §2's exits no longer said what ends their tree, and a third
implementation of confinement/v1 §7 had grown in the cas crate.

- **The cas crate's confinement canonicalizer is deleted.** Cloister had
  three implementations of §7's canonical form. The JavaScript one writes the
  manifest a harness run is confined by (`cli/lib/harness/launch.mjs`). The
  harness runner's recomputes the digest before it confines. The third, in
  `cloister-cas`, was called only by the dev certificate minter, to hash a
  manifest it serialized again. The minter now hashes the bytes the launcher
  wrote, so the digest the certificate commits is the digest of the bytes the
  runner is given. The third copy, its example and its test are gone. The two
  that remain each implement all of §7, including rule 5's list forms, and
  each is tested against every case of LLO's vectors, which
  `gen/vendor-llo-spec.mjs` vendors: `cli/lib/harness/confinement-canonical.mjs`
  in `test/wire/confinement-digest.test.ts` and
  `cli/test/harness/confinement-canonical.test.mjs`, and the runner's in its
  own `cargo test`, which no task ran until `harness:sandbox:test` joined
  `verify:strict`.
- **The harness runner's exit moved.** §2 said the tree goes when LLO ports
  its kernel-level confinement assertions (`ley-line-open-704853`). LLO did:
  the commitment checks in v0.15.0
  (`ley-line-open:rs/ll-open/runtime/tests/confinement_commitment.rs`), and in
  v0.21.0 a proof at the kernel that its native nono backend confines
  (`ley-line-open:rs/ll-open/runtime/tests/native_confinement.rs`). Two of the
  runner's assertions stay with cloister by design, since they verify a Signet
  certificate against a trust root and LLO holds none: a certificate that
  commits no digest, and one signed by another master. What is left is the run
  and those two checks. `cloister run` will confine the harness through LLO's
  native backend, reached as the host runtime's runs will be (ADR-0049's
  2026-07-31 amendment), and check the certificate with LLO's wasm verifier
  before it issues the run, as the lease gate already does.
- **The cas crate has a second part.** §2 named only the wasm32 bridge. The
  crate also holds ADR-0042's dev certificate minter, which mints with
  `leyline_sign`'s test helper. It goes when LLO's certificate minting can be
  reached without Rust, which §1 asks of LLO. On this date nothing filed
  tracks that ask.
- **LLO has merged the asks.** ley-line-open#602, #603, #605 and #606 are in
  LLO's v0.33.0 promotion to its main branch (2026-12-03). On this date no
  release tag carries them, and cloister pins releases, so the cas bridge and
  the host runtime wait on that release and then on cloister's port.

The budget does not change. No crate left, and cloister's Rust came down from
6,564 lines to 6,473.

### 7. Amendment (2026-12-23): the dev certificate minter leaves the cas crate

§6 left the cas crate a second part, ADR-0042's dev certificate minter
(`rs/crates/cas/examples/mint-dev-cert.rs`), which minted with
`leyline_sign`'s test helper, and named its exit: LLO's certificate minting
reached without Rust.

- **The minter is deleted, with the four dev-dependencies only it used**
  (`ed25519-dalek`, `rand`, `sha2` and `base64`). Other crates still use each,
  so the lockfile loses only the four lines of the cas crate's list. A run's
  certificates are issued by an authority the run makes (ADR-0042, amended
  2026-12-23), and written in JavaScript
  (`cli/lib/harness/lease-certificate.mjs`), signed with Web Crypto's Ed25519.
- **The bytes are LLO's.** `test/helpers/lease-cert.test.ts` holds what that
  file writes byte for byte to LLO's golden certificate, which
  `mint_test_cert` writes for the vector's inputs, and
  `test/wire/run-certificate.test.ts` reads a run's certificate with LLO's
  wasm verifier, which the gateway reads it with. A writer outside LLO is
  still a copy of LLO's form, so the ask moves rather than going: LLO exports
  from `leyline_sign`'s wasm build, which cloister already pins, the two
  halves of its minter, the to-be-signed certificate it writes for given
  claims and the certificate it assembles from that and a signature. A
  caller then signs with a key the wasm never holds, and
  `lease-certificate.mjs` goes.
- **The cas crate has one part again**, §2's wasm32 bridge, with the same
  exit.

The budget does not change: no crate left. Cloister's Rust came down from
6,684 lines to 6,504.

### 8. Amendment (2026-12-27): the cas crate stays for the key helper too

§7 left the cas crate one part, §2's wasm32 bridge. It has a second:
`rs/crates/cas/Cargo.toml` names LLO's `leyline-sign`, on a native target with
its `host` feature, and that row is how this workspace builds LLO's key helper,
`leyline-sign-helper`, for `task helper:start` (ADR-0019). No LLO release
carries the helper: `tools/release-assets.txt` lists none, and
`tools/feature-ledger.txt` lists the `host` feature as one LLO does not ship.

- **The bridge's exit is §2's**, and the crate outlives it.
- **The crate goes once an LLO release carries the helper** for the platforms
  it releases `leyline` for. `task helper:start` then runs that program, pinned
  by digest, and nothing here compiles it. The ask is LLO's to answer: cloister
  keeps no Rust, so host signing on cloister's side is a program it runs.
- **The Rust audit's exceptions go with it** (`rs/.cargo/audit.toml`,
  `rs/deny.toml`): each is for a crate the helper brings.

## Consequences

- ADR-0035's "bridge crates stay in cloister" ends with the cas crate's exit.
  No new bridge crate is added.
- When the last tree leaves, cloister's build drops its Rust toolchain, the
  wasm build, and `cargo audit` and `cargo deny`.
- Until then, a change to cloister's Rust is a fix, the connections bridge
  (§4), the limits bridge (§5), or one of these exits.
- Cloister's asks of LLO are the published wasm32 build
  (ley-line-open#605), a non-Rust way to build a run (ley-line-open#606), and
  the halves of its certificate minter exported from `leyline_sign`'s wasm
  build, so cloister writes no certificate of its own (§7).

## Alternatives considered

- **Keep the bridge crates (ADR-0035).** That keeps a Rust toolchain in
  cloister's build to call one function, BLAKE3. LLO owns it, so LLO should
  ship it.
- **Replace the cas bridge with an npm BLAKE3.** That was the state before
  `cloister-713b4e`. A digest-pinned LLO artifact keeps the reason that change
  was made.
- **Hand-write the execution/v1 messages in TypeScript.** ADR-0063 §1 refuses
  a copy of a schema another repository owns.
