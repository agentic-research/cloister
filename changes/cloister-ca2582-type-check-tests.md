### 2026-12 — The worker tests are type-checked

- `task type-check` read `src/` and `vault/src/` alone, and vitest strips a
  test's types and checks none, so nothing checked the worker tests. It now
  checks them with the code they test (`test/tsconfig.json`), whose `env` is
  the gateway's `Env` (`test/env.d.ts`). Checked, they did not compile: every
  binding a test read was unknown to the checker, and 69 other errors
  remained.
- What the check found: the vault store's forwarding test called `forward`
  without the service's declaration, and never checked that it was passed on;
  the prompt-injection fixtures stored credentials in a form the vault no
  longer reads; the notme CA-bundle proof Worker
  (`test/fixtures/notme-ca-bundle-proof`) imported a file by a path that does
  not exist, so it could not be built; and the alarm test's optional call to
  `ensureAlarmScheduled` would have called nothing, and passed, had the method
  gone.
- `src/manifest/bundle-drift-guard.ts` held a `Bundle` equal in the hand and
  the generated cluster types with every `readonly` stripped. It holds them
  exactly, and holds `Cluster` too: every cluster the schema parses is one the
  hand types describe. The hand types had no `tenantDispatch` route, which the
  schema has, and writable confinement lists where the schema's are
  read-only.
