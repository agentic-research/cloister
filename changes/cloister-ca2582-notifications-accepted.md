### 2026-12 — A notification is accepted with 202, never answered

- **The edge writes no answer to a notification** (`cloister-ca2582`). A
  message with no `id` member is a notification (JSON-RPC 2.0 §4.1), and
  Streamable HTTP has a server accept one with HTTP 202 and no body. The edge
  dispatched it as a request: it answered `notifications/initialized` and
  `notifications/roots/list_changed` with a result of its own at HTTP 200,
  answered any other notification with an error, and ran the tool that a
  `tools/call` with no id names. A notification is now gated as a request is,
  and one the gate admits is accepted with 202 and no body, with its receipt
  over that answer. None is dispatched: on the legacy revision,
  `notifications/roots/list_changed` forgets the peer's roots and tells each
  proxied upstream, as before, and every other notification does nothing. A
  notification's method sent with an id is a request for a method the gateway
  does not serve. [ADR-0015](docs/adr/0015-mcp-spec-alignment.md) records it,
  amended 2026-12-23, and the
  [threat model](docs/security/threat-model.md) §13.5 says what the gate does
  with one.
- **The lease checks take no answer id.** `verifyAndUpsertLease` and
  `gateAndVerify` (`src/routes/lease-middleware.ts`) took the id of the
  request they checked, which they never wrote, and each route that called
  them passed one, a placeholder where it had none. The id is given only to
  `leaseErrorResponse`, which writes the refusal.
