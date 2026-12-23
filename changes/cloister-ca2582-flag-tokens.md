### 2026-12 — A refused flag or argument is named whole

- The CLI named the flag or argument it refused by what Node's error message
  quoted, up to its first `'`, so `cloister cluster graph it's` was refused as
  `unexpected argument "it"`. It now reads Node's parse tokens and makes
  strict mode's checks over them, so a refusal names what was given, whole
  ([ADR-0077](docs/adr/0077-cli-is-declared-in-capnp.md), amended
  2026-12-23).
