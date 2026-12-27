### 2026-12 — Code nothing calls goes, and a refusal says what to change (`cloister-ca2582`)

- Where two inputs provide a capability a third requires, `cloister cluster
  generate` said to set a binding override, and `cluster.toml` has no field for
  one. It says to keep one provider, and to leave the capability out of every
  other input's `provides`. The matchmaker's override, which nothing passed,
  goes.
- `cloister init` and `cloister skills` run through the `cloister` command
  alone. `cli/commands/init.mjs` and `skills.mjs` also ran as scripts of their
  own, which only a test used.
- The identity bridge's `capabilityNames` goes: nothing called it.
