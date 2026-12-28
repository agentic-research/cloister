### 2026-12 — Code that only tests called leaves the CLI, and a test refuses more

- **Functions of `cli/` that only tests called are gone.** Most gave a test a
  part of what a command's own function answers, so the tests ask that function.
  Nothing a command does changes.
- **A test refuses a name that the shipped code declares and no code that runs
  reads** ([`lint/test/uncalled.test.mjs`](lint/test/uncalled.test.mjs)). One
  that waits for its reader is listed there, with the bead or the ADR it waits
  on.
