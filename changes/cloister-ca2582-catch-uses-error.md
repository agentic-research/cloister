### 2026-12 — lint:silent-swallow holds every catch clause to the error it catches

- The rail flagged a catch clause only when it bound no error and returned
  `null`, `undefined` or `false`. A clause that bound its error and never read
  it, returned an empty list or a refusal, or set a flag dropped the error all
  the same, and passed. On the trust/IO surface a catch clause now uses the
  error it catches, or says why not with `lint-allow-silent: <reason>`. It uses
  it when it binds it and the program reads a value it binds and does
  something with it, which TypeScript's checker decides: a name that shadows
  it is not it, a write is no read, and a read whose value the program drops
  (`void error`, `error;`) does nothing with it.
- Eighteen clauses on the surface dropped their error. Seven now log it: the
  trust store's retry drain, the bead-create orchestrator's attestation step,
  the MCP edge's receipt (its comment said the failure was logged; nothing
  logged it), the discovery document's epoch list, the dev overlay's
  `DEV_ALLOWED_SUBS`, and the receipt stream's close and cancel. Ten carry the
  reason the error adds nothing, each a refusal or a fallback that names the
  one failure the call can raise. The OAuth token route's `URLSearchParams`
  is no longer wrapped in a try: reading a string as a form never fails.
- `lint/lib/trust-surface.mjs` no longer exports `isConsoleCall`,
  `isStructuredLog` or `STRUCTURED_LOGGER`, which only the old rule read. The
  mutation probe's silent-swallow mutants follow the new rule.
