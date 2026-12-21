### 2026-12 — The upstream's answer returns as it was written, and the vault's refusals are told apart from it

- **The vault proxy returns an upstream's answer with its status, headers and
  body as the upstream wrote them**
  ([ADR-0082](docs/adr/0082-one-credential-injection-applied-by-the-vault-as-declared.md),
  amended again 2026-12-21). The vault's Durable Object returned eleven
  headers of an answer and dropped the rest, a redirect's `Location` among
  them. The one exception is the session an upstream opens for the vault's
  credential: with that credential, `Set-Cookie` and `Set-Cookie2` stay with
  the vault (`returnedResponse`, `vault/src/inject.ts`). An audit passthrough
  carries the caller's own credential, and returns every header.
- **The constant shapes are for the proxy's own failures**, as
  credential-isolation/v1 writes them. One type says what happened to a call
  (`VaultOutcome`): the vault refused it, the upstream answered, the request
  failed before an answer, or the vault failed. An upstream's own 401, 403,
  404, 429, 500 or 504 reaches the caller as the upstream wrote it, where the
  route wrote the first four in the shape of the vault's refusal. An
  upstream's 502 and 503 take Shape U, which keeps its status and none of the
  upstream's headers. The route's own refusals carry the proxy's `Server`,
  and the lease verifier's 503 is Shape U.
- **A receipt records each call that reached for the upstream**, with the
  upstream's status, and a refusal records none, as the spec's emission order
  says. The route recorded one for the vault's own 404 and 429.
- **The vault's own failures are never the caller's 400.** A secret the vault
  decrypts is held to the rule it was stored by (`secretRefusal`,
  `vault/src/vault.ts`): one it would not store is a 502 in Shape U, and the
  vault's log names the rule it broke. A `bodyField` path that names an empty
  segment, `__proto__`, `constructor` or `prototype` is refused when the
  gateway reads the declaration (`bodyFieldPathRefusal`).
- `test/routes/vault-upstream-answer.test.ts` calls through the route and the
  vault's Durable Object to a test upstream that answers with each status and
  sets cookies and headers, and reads what the caller receives and what the
  receipts record.
