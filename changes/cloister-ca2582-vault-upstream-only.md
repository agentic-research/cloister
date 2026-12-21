### 2026-12 — A request to an upstream follows no redirect, and one function says which headers it carries

- **A request the vault proxy makes to an upstream follows no redirect**
  ([ADR-0082](docs/adr/0082-one-credential-injection-applied-by-the-vault-as-declared.md),
  amended 2026-12-21). The caller receives the upstream's 3xx, as a reverse
  proxy relays one, so a credential goes to the upstream it was stored for
  and to no address an upstream names. This holds on every path to an
  upstream: the vault's Durable Object, the audit passthrough, and the
  in-memory path the route's tests take. `outboundRequest`
  (`vault/src/inject.ts`) makes each of those requests.
- **One function says which of the caller's headers a request to an upstream
  carries** (`forwardedHeaders`). None of the caller's hop to the gateway is
  carried, whichever credential the request carries: the lease,
  `Proxy-Authorization`, what the platform says of the hop (its address,
  location and client certificate), and the hop-by-hop fields of RFC 9110,
  with each field `Connection` names. The caller's own `Cookie`, `DPoP` and
  `X-Harness-Authorization` (carried as `Authorization`) reach the upstream
  in an audit passthrough alone. The passthrough kept a list of its own,
  which had the lease and `Host` and no other field.
- `test/routes/vault-upstream-hop.test.ts` calls through the route to an
  upstream that answers with a redirect, on each path, with each strategy,
  and reads what the upstream receives.
