# `rs/` — the Rust cloister still has

A Cargo workspace of two crates. Cloister keeps no Rust
([ADR-0084](../docs/adr/0084-cloister-keeps-no-rust.md)): `RUST_EXITS`
([`lint/rust-exits.mjs`](../lint/rust-exits.mjs)) names the work that ends
each crate, and `task lint:rust-exits` refuses a new one.

## Layout

| Path | Holds |
|------|-------|
| `crates/cas/` | `cloister-cas`: ley-line-open's BLAKE3 (`leyline-cas-ffi`) built for wasm32, with the exports cloister adds until ley-line-open's own build has them. Its `Cargo.toml` also names ley-line-open's `leyline-sign`, so this workspace can build the key helper |
| `crates/host-runtime/` | `cloister-host-runtime`: the native confinement and microVM boundary for tools ([ADR-0049](../docs/adr/0049-cloister-host-runtime.md)) |
| `Cargo.lock` | Every version the workspace builds with. `task rs:audit` checks each against the advisory database |
| `.cargo/audit.toml`, `deny.toml` | What that audit lets through of this workspace, each with its reason. It lets nothing through of another `Cargo.lock` |
| `rust-toolchain.toml` | The one toolchain release |
| `target/` | What cargo builds, and `llo-wasm/`, what cloister fetches. Gitignored |

## Pinning ley-line-open

LLO crates are pinned by **git rev AND version, and both must match**: cargo
resolves on the pair, so bumping the rev alone fails with a bare "location
searched" error that does not mention the version. Every LLO crate cloister pins
moves together, and `task llo:bump -- <tag>` moves them. `lint:upstream-pins`
reads every Cargo manifest and the lockfile each one resolves into, so it holds
them all; don't list them here, because a hand list drifts. They once drifted to
five different revs with `leyline-core` resolving three times in one lockfile,
which is what `cargo update -p leyline-core` refusing as *ambiguous* looks like.

The schema generator is not built from these pins.
`task schemas` runs LLO's own binaries of it, from the release
`schema-bridge.lock.json` names, held to the digests written there
(`cloister-9170d0`), and `lint:upstream-pins` holds that release to the crates'
version.

The files cloister keeps of its tree, its specs' vectors for one, are of that
release too. [`gen/ley-line-open.sha256`](../gen/ley-line-open.sha256) lists
each at its digest, and `gen/vendor-llo-spec.mjs`, which `task llo:bump` runs,
writes them all. Don't edit one. A vector a release adds is kept, or left out
with a reason, in that script's table.

## The wasm modules the Worker imports

`cloister dev wasm` puts both in place:

| Module | Where it comes from |
|---|---|
| `target/llo-wasm/leyline_sign.wasm` | ley-line-open's release, held to the digest `schema-bridge.lock.json` pins. [`src/wire/signet-verify.ts`](../src/wire/signet-verify.ts) verifies certificate chains with it |
| `target/wasm32-unknown-unknown/release/cloister_cas.wasm` | Built here, from `crates/cas`. [`src/wire/cas-hash.ts`](../src/wire/cas-hash.ts) hashes with it |

They are wasm because workerd starts no process and loads no native library
([ADR-0013](../docs/adr/0013-slice-grant-enforcement.md)), and ley-line-open's
because every consumer of a certificate then reads it with one implementation
([ADR-0035](../docs/adr/0035-cloister-llo-boundary.md)).

## The key helper

`task rs:sign:helper` builds `leyline-sign-helper`, ley-line-open's program
([ADR-0019](../docs/adr/0019-sign-only-helper-protocol.md)), from the commit
`crates/cas/Cargo.toml` pins, and `task helper:start` runs it
([GETTING-STARTED](../GETTING-STARTED.md#the-key-helper)).
