# Glossary

Canonical definitions for terms that get used in close proximity in
cloister docs and conversations and are easy to conflate. Add entries
here when a name has shown up in more than one place with a different
meaning, or when a future reader is likely to mistake it for a sibling.

Entries are alphabetical. Each entry names what the thing *is* (crate,
binary, protocol, concept), where it lives, and which sibling terms it
is **not**.

## leyline

**Two things: a protocol, and a program.**

*The protocol* is `leyline-net`, the signed-capnp wire cloister speaks at the
companion ↔ backend seam (the "internal wire"). Defined by
[ADR-0005: Internal wire = leyline-net (signed capnp); MCP/JSON-RPC only
at the public face](adr/0005-internal-wire-leyline-net.md).

- A frame is `sequence | publicKey | signature | contentHash` in capnp
  framing, Ed25519-signed, and AEAD-wrapped at the companion ↔ backend
  hop.
- cloister writes and reads the frames in TypeScript
  ([`src/wire/`](../src/wire/README.md)), from the schema in
  [`wire/`](../wire/README.md).
- ADR-0005 amendment: cloister ↔ companion is **plain capnp IPC** (no
  AEAD) inside the trust boundary. Only the outer companion ↔ backend
  hop is full leyline-net.

*The program* is `leyline`, the binary ley-line-open builds. Its daemon
(`leyline daemon --mcp-port 8384`) is the MCP server behind `lsp_*`,
`reparse` and the rest of ley-line-open's tools
([GETTING-STARTED §6a](../GETTING-STARTED.md#a-ley-line-open--for-lsp_-and-reparse--enrich--status)).

A command or "the leyline daemon" is the program; the wire, a frame or a
backend kind (`leylineNet`) is the protocol.

**Not to be confused with:** `leyline-sign`, `leyline-sign-helper`
(see below).

## leyline-sign

**A Rust crate upstream in LLO** (`agentic-research/ley-line-open`).
Path: `rs/ll-open/sign/` (Cargo manifest: `rs/ll-open/sign/Cargo.toml`).
Cloister pulls the crate via a git dep pinned by SHA in
[`rs/crates/cas/Cargo.toml`](../rs/crates/cas/Cargo.toml) (bead
`cloister-8f4d3f`; before 2026-07-09 the crate lived at cloister's
`rs/crates/sign/`, deleted with the LLO consolidation).

A library (`cdylib + staticlib + rlib`): Ed25519 certificate chains and
CMS (`SignedData` create/verify). It builds for wasm32 with the default
feature set, and the wasm artifact is byte-identical whether or not the
`host` feature is on. cloister consumes LLO's published `leyline_sign.wasm`
release asset, digest-pinned in `schema-bridge.lock.json` (`cloister dev
wasm`).

The same crate ships one binary, `leyline-sign-helper`, under the `host`
feature: see the next entry. The names share the `leyline-sign` prefix on
purpose.

## leyline-sign-helper

**A binary, not a crate.** The `host`-feature `[[bin]]` target of the
`leyline-sign` crate (upstream in LLO). Source: LLO's
`rs/ll-open/sign/src/bin/helper.rs`.

The cloister-side host signing daemon specified by
[ADR-0019: Sign-only trust-anchor-helper protocol](adr/0019-sign-only-helper-protocol.md).
Properties:

- Listens on `127.0.0.1:8786` (loopback HTTP, no TLS — never exposed
  off-host).
- Owns the master signing key via OS keystore (`keychain://` on macOS,
  `secret-tool://` / `keyring://` on Linux, `file://` for headless).
  Optional `op://` and `apple-password://` schemes gated behind the
  `host-extras` feature.
- Speaks the ADR-0019 phantom-token contract: caller hands the helper
  a key reference + payload; helper returns a signature without ever
  exposing the master secret to the caller's address space.
- Also answers `GET /resolve`, which returns the bytes of a key its
  allow-list (`LEYLINE_SIGN_RESOLVE_ALLOW`) names: how the vault reads
  its key ([GETTING-STARTED](../GETTING-STARTED.md#the-key-helper)).
- Names each caller by a bearer token (`LEYLINE_SIGN_CALLER_TOKENS`).
  The vault sends its own, `KEK_HELPER_TOKEN`, and asks nothing without
  it ([ADR-0019](adr/0019-sign-only-helper-protocol.md), amended
  2026-12-23).
- No supervisor unit ships: `task helper:start` runs it in the
  foreground, with the vault's token as its one caller's,
  `--require-auth`, and a signing list that allows nothing, since the
  vault never signs. ADR-0019 asks for a launchd unit on macOS and a
  systemd user unit on Linux, which neither repository has.

**Not to be confused with:** `leyline-sign`, the crate it is built from.

## signet-sign

**A Rust crate that no longer exists.** The
[`signet`](https://github.com/agentic-research/signet) repository's fork of
`leyline-sign`, at `signet/rs/crates/sign/`. signet deleted it for LLO's crate
(`signet-d583bd`), as cloister did its own copy. A document that names it is
older than that, and what it says of the crate is `leyline-sign`'s now.
