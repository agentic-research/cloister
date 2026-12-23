### 2026-12 — One scope grammar: what a request needs of a lease, and what a scope covers

- **Every scope is read by one grammar** (`cloister-ca2582`). A scope is `*`,
  or a kind and that kind's fixed number of components: `tool:<name>:<target>`,
  `disclosure:<peer>`, `oci:<operation>:<repository>` and
  `vault:<operation>:<service>`. A value is written one way, its UTF-8 with
  every octet that is not unreserved or `/` percent-encoded in uppercase hex,
  so two scopes are the same scope exactly when their texts are equal. A scope
  covers a need of its kind when each of its components is `*` or the need's,
  and `*` covers every scope. A certificate's scope, the scope a token is asked
  for, and each scope a bundle token carries are read by it (`readScope`,
  `src/routes/lease-scope.ts`).
- **Each route states what a request needs of a lease.** A `tools/call` needs
  `tool:<name>:<repo>`, with `*` where the call names no value there; every
  other MCP request, and every notification, needs a valid lease alone; a
  disclosure read needs `disclosure:<fp>`, a registry push
  `oci:write:<repository>`, and a call through the vault
  `vault:proxy:<service>`. A lease can be held to one service through the
  vault, and any valid lease lists the tools and initializes.
- **A 0.1.0 scope other than `*` no longer reads.** A certificate that
  carries one is refused `-32001`, naming the rule its scope breaks, and is
  minted again in the grammar: `<name>:<repo>` is `tool:<name>:<repo>`, and a
  disclosure scope writes the fingerprint's `:` as `%3A`.
  [interlace-spec 0.2.0-draft SCOPES.md](interlace-spec/0.2.0-draft/SCOPES.md)
  states the grammar, with vectors that `test/routes/lease-scope.test.ts`
  runs, and [ADR-0007](docs/adr/0007-interlace-substrate.md) records it,
  amended 2026-12-23.
  [ADR-0024](docs/adr/0024-credential-isolation-capability.md), amended the
  same day, names the vault's scope, and the threat model's §6.3 and §11 say
  what ships.
