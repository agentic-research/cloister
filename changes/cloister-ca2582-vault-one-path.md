### 2026-12 — The vault's Durable Object is the one path, and it applies each service's declared rate

- **Every call through the vault proxy that needs a credential goes to the
  vault's Durable Object**
  ([ADR-0082](docs/adr/0082-one-credential-injection-applied-by-the-vault-as-declared.md),
  amended 2026-12-23). The route's in-memory path, which only its tests
  took, is deleted with `InMemoryCredentialStore`: the credential store has
  one method, `forward`, and none returns a credential.
- **The vault applies a service's `rateLimitPerMinute` to each of its
  callers** (`declaredRate`, `vault/src/rate-bucket.ts`): a token bucket of
  the rate, refilled at the rate a minute and kept in the Durable Object's
  storage for each caller and service. A call over it is a 429 in the
  constant shape, with its `Retry-After` and no receipt.
- A path that names no service writes its denial entry, `service_undeclared`.
- Tests: each refusal through the route and the vault carries one body
  (`test/routes/vault-proxy-rejection-invariant.test.ts`); a streamed answer
  reaches the caller as it comes, and no receipt or metric holds the
  credential, the caller's body or its query
  (`test/routes/vault-upstream-answer.test.ts`); the declared rate, through
  the Durable Object (`test/vault-store.test.ts`) and the route
  (`test/routes/vault-proxy-route.test.ts`).
