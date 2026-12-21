### 2026-12 — The execution/v1 field-name count is retired; the CLI connects to LLO's socket in one module

- `lint:schema-claim` is removed. It guessed that a file restated
  [ADR-0063](docs/adr/0063-execution-v1-is-llo-owned-and-three-structs.md)'s
  contract from how many of the contract's field names the file wrote as
  object keys. §1 is held where a request crosses to LLO instead: `callLloJson`
  checks each request against the pinned artifact before it connects, and
  each reply after.
- `lint:runtime-processes` lists each module the CLI runs that imports one of
  Node's builtins that connect to a unix socket by its path, with what it
  connects to (`SOCKET_MODULES`), so a request reaches LLO's socket only
  through `callLloJson`. Its test connects with each builtin it names.
