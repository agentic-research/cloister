### 2026-12 — The documents on the signing helper and the vault say what holds

- The signing helper has been ley-line-open's crate since July, and four rows
  of the [threat model](docs/security/threat-model.md) still said what an
  earlier state of it did. Rows 15.5, 15.7 and 17.11 are closed at the commit
  cloister pins, and row 15.4 says what is left of it. Each keeps the status
  it was filed with.
- [ADR-0019](docs/adr/0019-sign-only-helper-protocol.md) no longer states a
  version of the signing library. ley-line-open's manifest names it,
  `rs/Cargo.lock` records it, and the amendment says what holds each thing the
  old pin stood for. It also says that neither repository ships a supervisor
  unit for the helper.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) called an old difference between
  two of the vault's refusals open. It is closed: a refused call gets one 404.
- [rs/README.md](rs/README.md) says where each wasm module the Worker imports
  comes from.
