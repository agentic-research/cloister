### 2026-12 — What a vault's service may be named is one rule

- `cloister cluster generate` refuses a `[[gateway.vaultProxyServices]]` whose
  `name` no request can give, and so does the gateway when it starts. A request
  names a service in its path, `/vault/proxy/<name>/…`, by 1 to 63 of a-z, 0-9,
  ".", "_" and "-", the first a letter or a digit
  (`cloister/credential-isolation/v1`). A service declared as `OpenAI` was taken,
  and every request for it was answered 404: name it `openai`.
- The vault stores no credential under such a name either. One rule says it for
  the route, the declaration and the vault (`serviceNameRefusal`,
  `vault/src/vault.ts`).
- The vault's library no longer holds the storage interface and the four
  functions it was lifted with, which nothing but their tests called
  ([ADR-0082](docs/adr/0082-one-credential-injection-applied-by-the-vault-as-declared.md),
  amended 2026-12-28).
