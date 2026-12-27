### 2026-12 — the harness sandbox links no keyring, and each Rust lock is audited by itself (`cloister-ca2582`)

- `cloister-harness`, the binary `cloister run` confines a harness with, builds
  nono without its keyring client, which it never used. Its `Cargo.lock` holds 64
  packages fewer.
- `task rs:audit` audits each `Cargo.lock` from its own directory. The exceptions
  in `rs/.cargo/audit.toml` were read for every lock, and are now for `rs/` alone.
- One exception is added, for RUSTSEC-2026-0724: on Linux, ley-line-open's key
  helper reads the Secret Service through `keyring` 3, which takes no fixed
  release of zbus. It ends when ley-line-open moves off it
  (`ley-line-open-275db8`), and `cargo deny` refuses it once nothing needs it. The
  [threat model](docs/security/threat-model.md) says what it can do (§17, row
  17.14).
