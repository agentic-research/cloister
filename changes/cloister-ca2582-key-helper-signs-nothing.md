### 2026-12 — The key helper this repository starts resolves the vault's key and signs nothing

- `task helper:start` gives the key helper a signing list that allows nothing
  (`LEYLINE_SIGN_SIGN_ALLOW`), with `--require-sign-allow`, so it refuses
  every `POST /sign`. The vault, its one caller, asks it for its key's bytes
  and never for a signature. The list is the task's, whatever the shell
  holds: run a helper that signs with a list of its own, by
  [ADR-0019's requirement 14](docs/adr/0019-sign-only-helper-protocol.md).
- The gate runs the helper it builds from the pinned ley-line-open commit, by
  the command the task writes, and asks it for a key and a signature
  (`dev/test/helper-start.test.mjs`). `task test:node` builds it first.
- [ARCHITECTURE](docs/ARCHITECTURE.md)'s table of the helper's settings says
  what the pinned helper does with each, and names two it left out.

  ([ADR-0019](docs/adr/0019-sign-only-helper-protocol.md), amended
  2026-12-26; [threat model](docs/security/threat-model.md) row V.6.)
